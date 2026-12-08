import path from "node:path";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import { createRenderer, nextTick, ref, ssrContextKey } from "vue";
import { compileScript, compileTemplate, parse } from "@vue/compiler-sfc";
import { transformSync } from "esbuild";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as AssistantFinishing from "@local/vibe64-runtime/shared/assistantFinishing";
import * as PassesComposable from "../../src/composables/useVibe64Passes.js";

const mocks = vi.hoisted(() => ({ resource: null }));
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({ useEndpointResource: (options) => {
  mocks.resource.options = options;
  return mocks.resource;
} }));
vi.mock("@/composables/useVibe64ProjectScope.js", async () => {
  const { ref: vueRef } = await import("vue");
  return { useVibe64ProjectSlug: () => vueRef("demo") };
});
vi.mock("vuetify", async () => {
  const { ref: vueRef } = await import("vue");
  return { useDisplay: () => ({ xs: vueRef(false) }) };
});
vi.mock("vuetify/components", () => ({ VBottomSheet: {}, VMenu: {} }));

import {
  EARLIER_GENESIS_IDENTITY_PASS,
  EARLIER_GENESIS_MASTER_PASS,
  GENESIS_MASTER_PASS,
  GENESIS_PASSES,
  GENESIS_UI_MASTERCLASS_PASS
} from "../fixtures/genesisPasses.js";
import { runKey, seriesMessage, useVibe64Passes } from "../../src/composables/useVibe64Passes.js";
import Vibe64PassesMenu from "../../src/components/studio/vibe64-session/Vibe64PassesMenu.vue";
import Vibe64PassSuggestion from "../../src/components/studio/vibe64-session/Vibe64PassSuggestion.vue";

const DAY = 24 * 60 * 60 * 1000;
// The server's read: the adapter's passes, with when each last completed in the project.
const listed = (states = {}) => GENESIS_PASSES.map((pass) => ({
  ...pass, lastRun: null, commitsSince: 12, snoozedUntil: "", dismissed: false, ...states[pass.id]
}));
let apps = [];
const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
function mount(component, props = {}) {
  const app = renderer.createApp({ ...component, render: () => null }, props);
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  apps.push(app);
  return app._instance.setupState;
}
function passes({ idle = ref(true), send = vi.fn(async () => ({ ok: true })) } = {}) {
  let state;
  mount({ setup() {
    state = useVibe64Passes({ session: () => ({ sessionId: "session-1" }), sessionsApiPath: "/api/sessions", enabled: true, idle, send });
    return {};
  } });
  return { state, send, idle };
}
beforeEach(() => {
  mocks.resource = {
    // The order Genesis runs several passes in; nothing to mark done.
    data: ref({ ok: true, passes: listed(), master: { passes: GENESIS_MASTER_PASS.passes }, markDone: {}, recommendation: "" }),
    isLoading: ref(false),
    loadError: ref(""),
    reload: vi.fn(async () => {}),
    save: vi.fn(async () => ({ ok: true }))
  };
});
afterEach(() => {
  for (const app of apps) app.unmount();
  apps = [];
});

it("lists Genesis's passes from the session's read, each with when it last completed or Never completed", () => {
  const ran = new Date(Date.now() - 3 * DAY);
  mocks.resource.data.value.passes = listed({ "quality-pass": { lastRun: ran.toISOString(), commitsSince: 7 } });
  const { state } = passes();
  expect(mocks.resource.options.path.value).toBe("/api/sessions/session-1/passes");
  expect(state.passes.value.map(({ id, title, description }) => ({ id, title, description })))
    .toEqual(GENESIS_PASSES.map(({ id, title, description }) => ({ id, title, description })));
  const menu = mount(Vibe64PassesMenu, { passes: state });
  expect(menu.list.map(({ title }) => title)).toEqual(GENESIS_PASSES.map(({ title }) => title));
  const date = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" }).format(ran);
  expect(menu.lastRunLabel(menu.list.find(({ id }) => id === "quality-pass"))).toBe(`Last: ${date} · 7 commits since`);
  expect(menu.lastRunLabel(menu.list.find(({ id }) => id === "deslop"))).toBe("Never completed");
  expect(state.unavailable.value, "a read without a reason runs passes").toBe("");
});

it("each run Genesis offers sends its own request verbatim to Main chat as the person's message for Genesis's task, naming the run", async () => {
  const since = {
    id: "since-last",
    label: "Since last completed (abc1234, 42 commits)",
    request: "Quality pass: the changes since commit abc1234, judged against the whole app."
  };
  const quality = GENESIS_PASSES.find(({ id }) => id === "quality-pass");
  const [whole, deep] = quality.runs;
  mocks.resource.data.value.passes = listed({ "quality-pass": { lastRun: new Date().toISOString(), runs: [whole, since, deep] } });
  const starting = [];
  const send = vi.fn(async () => {
    starting.push(state.starting.value);
    return { ok: true };
  });
  const { state } = passes({ send });
  const menu = mount(Vibe64PassesMenu, { passes: state });
  const pass = state.passes.value.find(({ id }) => id === "quality-pass");
  for (const passRun of pass.runs) {
    menu.opened = true;
    await menu.start(pass, passRun);
    expect(send).toHaveBeenLastCalledWith({ message: passRun.request, genesisTask: "quality-pass", passRun: passRun.id, submissionKind: "send" });
    expect(menu.opened).toBe(false);
  }
  expect(send.mock.calls.map(([input]) => input.message)).toEqual(["Quality pass the whole app.", since.request, "Quality pass the whole app deeply."]);
  expect(starting).toEqual(["quality-pass:whole", "quality-pass:since-last", "quality-pass:deep"]);
  expect(runKey(pass, since)).toBe("quality-pass:since-last");
  expect(state.starting.value).toBe("");
  expect(state.error.value).toBe("");
  expect(mocks.resource.reload).toHaveBeenCalled();
});

it("a project whose own Genesis runs no pass reads Genesis's reason, and its passes offer no run", () => {
  const reason = "This Genesis source (genesis-compiler 1.10.15) cannot run passes.";
  mocks.resource.data.value = { ok: true, unavailable: reason, recommendation: "",
    passes: listed(Object.fromEntries(GENESIS_PASSES.map(({ id }) => [id, { unavailable: reason, runs: [] }]))) };
  const { state } = passes();
  expect(state.unavailable.value).toBe(reason);
  expect(state.passes.value.map(({ runs }) => runs.length)).toEqual(GENESIS_PASSES.map(() => 0));
});

it("a refused Run keeps the list open with Main chat's reason", async () => {
  const send = vi.fn(async () => {
    throw new Error("Quality pass uses the Senior model in its own turn. Finish or stop the current turn, then send Quality pass again.");
  });
  const { state } = passes({ send });
  const menu = mount(Vibe64PassesMenu, { passes: state, blockedReason: "" });
  menu.opened = true;
  const pass = state.passes.value.find(({ id }) => id === "quality-pass");
  await menu.start(pass, pass.runs[0]);
  expect(menu.opened).toBe(true);
  expect(state.error.value).toMatch(/^Quality pass uses the Senior model in its own turn/u);
  expect(state.starting.value).toBe("");
});

it("suggests the pass the server's rule picked; Later and Dismiss change only the suggestion", async () => {
  mocks.resource.data.value = { ok: true, recommendation: "quality-pass",
    passes: listed({ "quality-pass": { lastRun: new Date(Date.now() - 18 * DAY).toISOString(), commitsSince: 42 } }) };
  const { state, send } = passes();
  expect(state.recommendation.value.id).toBe("quality-pass");
  const suggestion = mount(Vibe64PassSuggestion, { passes: state, pass: state.recommendation.value });
  expect(suggestion.headline).toBe("Your app has changed a lot since Quality pass was last completed. Run it again?");
  expect(suggestion.detail).toBe("42 commits in 18 days.");
  await state.snooze(state.recommendation.value);
  expect(mocks.resource.save).toHaveBeenLastCalledWith({ passId: "quality-pass", action: "snooze" },
    { path: "/api/sessions/session-1/passes/recommendation", method: "POST" });
  await state.dismiss(state.recommendation.value);
  expect(mocks.resource.save).toHaveBeenLastCalledWith({ passId: "quality-pass", action: "dismiss" },
    { path: "/api/sessions/session-1/passes/recommendation", method: "POST" });
  expect(mocks.resource.reload).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();

  const never = { ...state.passes.value.find(({ id }) => id === "data-pass"), commitsSince: 60 };
  const first = mount(Vibe64PassSuggestion, { passes: state, pass: never });
  expect(first.headline).toBe("Data pass has never been completed on this app. Run it?");
  expect(first.detail).toBe("60 commits so far.");
});

it("nothing runs a pass by itself: a suggestion, a finished turn and an opened list only read", async () => {
  mocks.resource.data.value = { ok: true, recommendation: "deslop", passes: listed({ deslop: { commitsSince: 90 } }) };
  const idle = ref(false);
  const { state, send } = passes({ idle });
  mount(Vibe64PassSuggestion, { passes: state, pass: state.recommendation.value });
  const menu = mount(Vibe64PassesMenu, { passes: state });
  idle.value = true;
  await nextTick();
  expect(mocks.resource.reload).toHaveBeenCalledTimes(1);
  menu.onOpenChange(true);
  expect(mocks.resource.reload).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();
});

it("Passes never offers Genesis's deep run: Run covers each pass's changes since it last ran, or the full codebase", async () => {
  const { state, send } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  expect(menu.DEEP_NOTE, "no word about deep").toBeUndefined();
  for (const scope of ["since-last", "whole"]) {
    menu.selected = ["security-pass"];
    menu.openRun();
    menu.scope = scope;
    await menu.runChosen();
  }
  expect(send.mock.calls.map(([input]) => input.passRun), "a pass that never ran covers the whole app either way").toEqual(["whole", "whole"]);
  expect(send.mock.calls.some(([input]) => input.passRun === "deep")).toBe(false);
});

it("passes are selected as emails are: a line or its tick selects it, Select all selects every pass that runs with others", () => {
  const { state } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  expect(menu.selected, "none until the person selects them").toEqual([]);
  const review = menu.list.find(({ id }) => id === "review");
  menu.toggle(review);
  expect(menu.selected).toEqual(["review"]);
  menu.toggle(review);
  expect(menu.selected).toEqual([]);
  menu.toggleAll();
  expect(menu.selected).toEqual(menu.runnable);
  expect(menu.allSelected).toBe(true);
  expect(menu.runnable, "Select all leaves out the passes that run only on their own").toEqual(GENESIS_MASTER_PASS.passes);
  menu.toggleAll();
  expect(menu.selected, "with all selected, the bar's tick clears them").toEqual([]);
  menu.toggle(review);
  menu.toggleAll();
  expect(menu.selected, "with some selected, as in a mail list, it clears them too").toEqual([]);
  expect(menu.allSelected).toBe(false);
});

it("Run asks what one pass covers: since it last ran by default, else the full codebase; never ran says it covers everything", async () => {
  const quality = GENESIS_PASSES.find(({ id }) => id === "quality-pass");
  const since = { id: "since-last", label: "Since last completed (abc1234, 3 commits)", request: "Quality pass: the changes since commit abc1234, judged against the whole app." };
  const lastRun = new Date().toISOString();
  mocks.resource.data.value.passes = listed({ "quality-pass": { lastRun, commitsSince: 3, runs: [...quality.runs, since] } });
  const { state, send } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  menu.toggle(menu.list.find(({ id }) => id === "quality-pass"));
  menu.opened = true;
  menu.openRun();
  expect([menu.choosing, menu.scope, menu.runTitle, menu.runSubtitle]).toEqual([true, "since-last", "Run Quality pass", ""]);
  const date = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" }).format(new Date(lastRun));
  expect(menu.sinceLastNote).toBe(`Its changes since ${date} · 3 commits since.`);
  await menu.runChosen();
  expect(send).toHaveBeenLastCalledWith({ message: since.request, genesisTask: "quality-pass", passRun: "since-last", submissionKind: "send" });
  expect([menu.opened, menu.choosing, menu.selected], "the dialog and the list close, the selection clears").toEqual([false, false, []]);

  menu.toggle(menu.list.find(({ id }) => id === "quality-pass"));
  menu.openRun();
  menu.scope = "whole";
  await menu.runChosen();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ genesisTask: "quality-pass", passRun: "whole" }));

  menu.toggle(menu.list.find(({ id }) => id === "deslop"));
  menu.openRun();
  expect(menu.sinceLastNote).toBe("It has never run here, so this covers the full codebase.");
  await menu.runChosen();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ genesisTask: "deslop", passRun: "whole" }));
});

it("several selected passes run one after another in Genesis's order; the dialog names those that never ran", async () => {
  mocks.resource.data.value.passes = listed({ "quality-pass": { lastRun: new Date().toISOString() }, "ux-pass": { lastRun: new Date().toISOString() } });
  const { state, send } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  expect(state.order.value).toEqual(GENESIS_MASTER_PASS.passes);
  menu.selected = ["deslop", "ux-pass", "quality-pass"];
  menu.opened = true;
  menu.openRun();
  expect(menu.runTitle).toBe("Run 3 passes");
  expect(menu.runSubtitle).toBe("Quality pass, User experience pass and Deslop, one after another.");
  expect(menu.sinceLastNote).toBe("Each pass covers its changes since it last ran; Deslop never ran, so it covers the full codebase.");
  await menu.runChosen();
  expect(send).toHaveBeenLastCalledWith({ message: "Run Quality pass, User experience pass and Deslop since their last completed run.",
    passes: ["quality-pass", "ux-pass", "deslop"], passRun: "since-last", submissionKind: "send" });
  expect([menu.opened, menu.choosing, menu.selected]).toEqual([false, false, []]);
  menu.selected = ["deslop", "review", "quality-pass"];
  menu.openRun();
  expect(menu.sinceLastNote).toBe("Each pass covers its changes since it last ran; Review and Deslop never ran, so they cover the full codebase.");
  menu.selected = ["review", "data-pass"];
  menu.openRun();
  expect(menu.sinceLastNote).toBe("None of them has run here yet, so they cover the full codebase.");
  menu.scope = "whole";
  await menu.runChosen();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ message: "Run Review and Data pass on the whole app.", passRun: "whole" }));
  expect(seriesMessage(["Review"], "since-last")).toBe("Run Review since their last completed run.");
  send.mockClear();
  expect(await state.runSeries([], "whole")).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

// The owner (6 Dec 2026): the passes Genesis runs only on request are a different kind, so they get a place of their own,
// and the regular rows show in the order they run (they showed in Genesis's listing order: Deslop, UI pass, Visual
// identity, Quality pass, …).
it("the regular passes show in the order they run, then One-off passes: the Visual identity and the UI masterclass pass, run each from its row, never selected", async () => {
  for (const identity of [GENESIS_PASSES.find(({ id }) => id === "identity-pass"), EARLIER_GENESIS_IDENTITY_PASS]) {
    const master = identity.recommend.when === "on-request" ? GENESIS_MASTER_PASS : EARLIER_GENESIS_MASTER_PASS;
    mocks.resource.data.value = { ok: true, master: { passes: master.passes }, markDone: {}, recommendation: "",
      passes: [...listed({ "identity-pass": identity }), { ...GENESIS_UI_MASTERCLASS_PASS, commitsSince: 12, snoozedUntil: "", dismissed: false }] };
    const { state, send } = passes();
    const menu = mount(Vibe64PassesMenu, { passes: state });
    expect(menu.groups.map(({ title, passes: rows }) => [title, rows.map(({ id }) => id)])).toEqual([
      ["", ["review", "test-pass", "security-pass", "data-pass", "quality-pass", "speed-pass", "ux-pass", "ui-pass", "deslop"]],
      ["One-off passes", ["identity-pass", "ui-masterclass-pass"]]
    ]);
    expect(menu.ONLY_WHEN_NAMED_NOTE).toBe("Runs only when you ask for it by name, on its own: never with other passes.");
    // Never in the selection: a line or Select all leaves them out.
    menu.toggle(menu.groups[1].passes[0]);
    expect(menu.selected).toEqual([]);
    menu.toggleAll();
    expect(menu.selected).toEqual(menu.groups[0].passes.map(({ id }) => id));
    expect(menu.runnable, "Select all runs Genesis's Master pass order, which leaves them out").toEqual(GENESIS_MASTER_PASS.passes);
    // A row's own Run opens the dialog for that pass alone, and the selection stays as it was.
    menu.openRun(menu.groups[1].passes[1]);
    expect([menu.choosing, menu.runTitle, menu.runSubtitle]).toEqual([true, "Run UI masterclass pass", ""]);
    await menu.runChosen();
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ message: "UI masterclass pass the whole app.", genesisTask: "ui-masterclass-pass" }));
    expect(menu.selected).toEqual(menu.groups[0].passes.map(({ id }) => id));
    expect(menu.choosing).toBe(false);
  }
});

it("no pass runs after a plan: the menu has no After a plan or Deeply, and a stopped plan's Retry and Fix it only act on the plan", async () => {
  const { state, send } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  expect(Object.keys(menu).filter((key) => /afterPlan|deeply|planLine|plansPasses/iu.test(key))).toEqual([]);
  // Retry: the plan goes back to the state it stopped in. Fix it: the AI gets what stopped it and builds again.
  await state.planRetry();
  expect(send).toHaveBeenLastCalledWith({ message: "Resume the plan where it stopped.", passAction: "continue", submissionKind: "send" });
  await state.planFix();
  expect(send).toHaveBeenLastCalledWith({ message: "Fix what stopped the plan.", passAction: "fix", submissionKind: "send" });
  expect(state.planContinue, "the plan's only Continue is Retry").toBeUndefined();
});

it("Mark done shows only on the passes the server proved covered, records them through the session's passes, and keeps a refusal's reason", async () => {
  mocks.resource.data.value.markDone = { review: true };
  const { state, send } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  expect(menu.list.filter(menu.markDone).map(({ id }) => id)).toEqual(["review"]);
  expect(menu.marking(menu.list.find(({ id }) => id === "review")), "nothing is being marked").toBe(false);
  let finishSave;
  mocks.resource.save.mockImplementationOnce(() => new Promise((resolve) => { finishSave = resolve; }));
  const marked = state.markPassesDone(["review"]);
  expect(menu.marking(menu.list.find(({ id }) => id === "review")), "its own row shows it pending").toBe(true);
  expect(menu.marking(menu.list.find(({ id }) => id === "deslop")), "no other row does").toBe(false);
  expect(menu.markBlocked, "nothing else changes the list meanwhile").toBe(true);
  finishSave({ ok: true });
  expect(await marked).toBe(true);
  expect(menu.markBlocked).toBe(false);
  expect(mount(Vibe64PassesMenu, { passes: state, blockedReason: "The assistant is working." }).markBlocked,
    "never while the AI is at work, as the server refuses it then").toBe(true);
  expect(mocks.resource.save).toHaveBeenLastCalledWith({ passIds: ["review"] }, { path: "/api/sessions/session-1/passes/done", method: "POST" });
  expect(mocks.resource.reload).toHaveBeenCalled();
  mocks.resource.save.mockRejectedValueOnce(new Error("The session changed since the plan's Review and Deslop."));
  expect(await state.markPassesDone(["review"])).toBe(false);
  expect(state.error.value).toBe("The session changed since the plan's Review and Deslop.");
  expect(state.changing.value).toBe("");
  expect(send).not.toHaveBeenCalled();
});

it("a suggestion offers one Run, since the pass last completed or the full codebase, never its deep run", () => {
  mocks.resource.data.value = { ok: true, recommendation: "quality-pass", master: null,
    passes: listed({ "quality-pass": { lastRun: new Date(Date.now() - 18 * 24 * 60 * 60 * 1000).toISOString(), commitsSince: 42 } }) };
  const { state } = passes();
  const suggestion = mount(Vibe64PassSuggestion, { passes: state, pass: state.recommendation.value });
  expect(state.recommendation.value.runs.map(({ id }) => id)).toEqual(["whole", "deep"]);
  expect(suggestion.usualRun.id, "this listing offers no since-last run, so Run covers the full codebase").toBe("whole");
  const since = { ...state.recommendation.value, runs: [...state.recommendation.value.runs, { id: "since-last", label: "Since", request: "Since." }] };
  expect(mount(Vibe64PassSuggestion, { passes: state, pass: since }).usualRun.id).toBe("since-last");
  expect(state.order.value, "a read without Genesis's order keeps its list order, without the Visual identity, run only when named")
    .toEqual(GENESIS_PASSES.filter(({ id }) => id !== "identity-pass").map(({ id }) => id));
});

// The menu as its template renders it, on a renderer that, as the browser's, sets an element's property only when the
// rendered value changes. Vuetify's widgets are stand-ins; the checkbox keeps Vuetify 4's own rule: a click toggles the
// native tick, and the new value is emitted only when it differs from model-value (VSelectionControl's onInput,
// proxiedModel's setter), so a model-value a click leaves unchanged leaves the native tick wrong.
function renderedMenu(state) {
  const filename = path.resolve("src/components/studio/vibe64-session/Vibe64PassesMenu.vue");
  const descriptor = parse(readFileSync(filename, "utf8"), { filename }).descriptor;
  const script = compileScript(descriptor, { id: "passes-menu" });
  const compiled = compileTemplate({ source: descriptor.template.content, filename, id: "passes-menu",
    compilerOptions: { bindingMetadata: script.bindings } });
  expect(compiled.errors).toEqual([]);
  const slotOnly = { inheritAttrs: false, setup: (_props, { slots }) => () => slots.default?.() };
  const imports = { vue: Vue, vuetify: { useDisplay: () => ({ xs: ref(false) }) }, "vuetify/components": { VBottomSheet: slotOnly, VMenu: slotOnly },
    "@local/vibe64-runtime/shared/assistantFinishing": AssistantFinishing, "@/composables/useVibe64Passes.js": PassesComposable,
    // v-pending is the menu's own directive import; its busy look is not what these tests read.
    "@jskit-ai/shell-web/client/directives/vPending": { vPending: {} } };
  const module = { exports: {} };
  new Function("require", "module", "exports", transformSync(script.content, { format: "cjs" }).code)((name) => imports[name], module, module.exports);
  const template = { exports: {} };
  new Function("require", "module", "exports", transformSync(compiled.code, { format: "cjs" }).code)(() => Vue, template, template.exports);
  const component = { ...module.exports.default, render: template.exports.render };
  const renderer = Vue.createRenderer({
    createElement: (tag) => ({ tag, props: {}, children: [] }),
    createText: (text) => ({ text, props: {}, children: [] }), createComment: (text) => ({ comment: text, props: {}, children: [] }),
    insert(node, parent, anchor) {
      if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
      node.parent = parent;
      const at = anchor ? parent.children.indexOf(anchor) : -1;
      parent.children.splice(at < 0 ? parent.children.length : at, 0, node);
    },
    remove(node) { node.parent?.children.splice(node.parent.children.indexOf(node), 1); node.parent = null; },
    parentNode: (node) => node.parent, nextSibling: (node) => node.parent?.children[node.parent.children.indexOf(node) + 1],
    patchProp(node, key, _old, value) { node.props[key] = value; },
    setElementText(node, text) { node.text = text; node.children = []; }, setText(node, text) { node.text = text; }
  });
  // Every slot, such as a radio's label, renders in its widget.
  const widget = { setup: (_props, { attrs, slots }) => () => Vue.h("div", attrs, Object.values(slots).flatMap((slot) => slot())) };
  const checkbox = { props: ["modelValue", "indeterminate"], emits: ["update:modelValue"], setup: (props, { attrs, emit }) => () => Vue.h("input", {
    "aria-label": attrs["aria-label"], checked: props.modelValue === true, indeterminate: props.indeterminate,
    onChange: (event) => { if (event.target.checked !== props.modelValue) emit("update:modelValue", event.target.checked); }
  }) };
  // Vuetify's dialog: role dialog and its own attributes, such as its name, on the same element.
  const dialog = { props: ["modelValue"], setup: (props, { attrs, slots }) => () => Vue.h("div", { ...attrs, role: "dialog" }, props.modelValue ? slots.default?.() : []) };
  const root = { props: {}, children: [] };
  const app = renderer.createApp({ render: () => Vue.h(component, { passes: state }) });
  for (const tag of ["v-btn", "v-card", "v-card-text", "v-card-actions", "v-alert", "v-skeleton-loader", "v-spacer", "v-radio-group", "v-radio"]) {
    app.component(tag, widget);
  }
  app.component("VCheckboxBtn", checkbox);
  app.component("VDialog", dialog);
  app.directive("pending", {});
  app.mount(root);
  apps.push(app);
  const all = (node) => [node, ...node.children.flatMap(all)];
  const text = (node) => all(node).map((each) => each.text || "").join("").trim();
  const find = (match) => all(root).find(match);
  return {
    find,
    text,
    count: () => text(find((node) => node.props.class === "text-label-large vibe64-passes__count")),
    // A click on a native checkbox: the browser toggles its tick, then tells the page.
    async click(input) {
      input.props.checked = !input.props.checked;
      input.props.onChange({ target: input.props });
      await nextTick();
    }
  };
}

// The nightly @passes-menu (run 47724961321, public ebcf306c): with passes selected, the bar's tick cleared them, and the
// next click read "Select passes to run" again. The tick showed all selected only, so clearing left its model-value false,
// the native tick stayed ticked, and the next click unticked it without a change to emit.
it("each click of the bar's tick flips it, as the browser's checkbox flips: from some selected it clears them, then selects all", async () => {
  const { state } = passes();
  const menu = renderedMenu(state);
  await nextTick();
  const tick = menu.find((node) => node.tag === "input" && node.props["aria-label"] === "Select all passes");
  const line = (title) => menu.find((node) => node.props.class === "vibe64-passes__line" && menu.text(node).startsWith(title));
  line("Review").props.onClick();
  await nextTick();
  expect(menu.count()).toBe("1 selected");
  await menu.click(tick);
  expect(menu.count(), "with some selected, the tick clears them").toBe("Select passes to run");
  expect(tick.props.checked, "and shows no tick").toBe(false);
  await menu.click(tick);
  expect(menu.count(), "the next click selects every pass that runs with others").toBe(`${GENESIS_MASTER_PASS.passes.length} selected`);
  expect(tick.props.checked).toBe(true);
  await menu.click(tick);
  expect(menu.count()).toBe("Select passes to run");
  expect(tick.props.checked).toBe(false);
});

// The nightly @passes (run 47724961321): Run's dialog showed "Run Quality pass" as its title but had no name, so a screen
// reader, and getByRole("dialog", { name }), could not tell it from any other dialog.
it("Run's dialog is named for what it runs", async () => {
  const { state } = passes();
  const menu = renderedMenu(state);
  await nextTick();
  menu.find((node) => node.props.class === "vibe64-passes__line" && menu.text(node).startsWith("Quality pass")).props.onClick();
  await nextTick();
  menu.find((node) => node.tag === "div" && node.props.color === "primary" && menu.text(node) === "Run").props.onClick({ stopPropagation() {} });
  await nextTick();
  const dialog = menu.find((node) => node.props.role === "dialog");
  expect(menu.text(dialog)).toContain("Since it last ran");
  expect(dialog.props["aria-label"]).toBe("Run Quality pass");
});

// The full test suite's reminder (the reserved id full-test-suite): not a Genesis pass, so its own title and no runs;
// Run sends Main chat's full test suite request, and Later and Dismiss are the suggestion's own.
const FULL_TEST_SUITE_REQUEST = { message: "Run the full test suite", fullTestSuite: true, submissionKind: "send" };

it("suggests the full test suite when the server's rule picks it, in its own words, with or without a recorded pass", async () => {
  mocks.resource.data.value = { ok: true, recommendation: "full-test-suite", passes: listed(),
    fullTestSuite: { lastPassedAt: new Date(Date.now() - 9 * DAY).toISOString(), commitsSince: 31, snoozedUntil: "", dismissed: false } };
  const { state, send } = passes();
  expect(state.recommendation.value).toMatchObject({ id: "full-test-suite", title: "Full test suite", commitsSince: 31, runs: [] });
  const suggestion = mount(Vibe64PassSuggestion, { passes: state, pass: state.recommendation.value });
  expect(`${suggestion.headline} ${suggestion.detail}`).toBe("The full test suite hasn't passed on this app for 9 days and 31 commits. Run it?");
  await suggestion.runNow();
  expect(send).toHaveBeenLastCalledWith(FULL_TEST_SUITE_REQUEST);
  await state.snooze(state.recommendation.value);
  expect(mocks.resource.save).toHaveBeenLastCalledWith({ passId: "full-test-suite", action: "snooze" },
    { path: "/api/sessions/session-1/passes/recommendation", method: "POST" });
  await state.dismiss(state.recommendation.value);
  expect(mocks.resource.save).toHaveBeenLastCalledWith({ passId: "full-test-suite", action: "dismiss" },
    { path: "/api/sessions/session-1/passes/recommendation", method: "POST" });

  mocks.resource.data.value = { ...mocks.resource.data.value, fullTestSuite: { lastPassedAt: null, commitsSince: 1, snoozedUntil: "", dismissed: false } };
  const never = mount(Vibe64PassSuggestion, { passes: state, pass: state.recommendation.value });
  expect(`${never.headline} ${never.detail}`).toBe("Vibe64 has no record of the full test suite passing on this app. Run it? 1 commit so far.");
});

it("the Passes list heads with the full test suite: due when suggested, otherwise its last pass; its Run sends the full test suite request", async () => {
  const passed = new Date(Date.now() - 2 * DAY);
  mocks.resource.data.value = { ...mocks.resource.data.value,
    fullTestSuite: { lastPassedAt: passed.toISOString(), commitsSince: 4, snoozedUntil: "", dismissed: false } };
  const { state, send } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  expect(menu.suiteDue).toBe(false);
  const date = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" }).format(passed);
  expect(menu.suiteLabel).toBe(`Last passed: ${date} · 4 commits since`);
  menu.opened = true;
  await menu.startSuite();
  expect(send).toHaveBeenLastCalledWith(FULL_TEST_SUITE_REQUEST);
  expect(menu.opened).toBe(false);

  mocks.resource.data.value = { ...mocks.resource.data.value, recommendation: "full-test-suite",
    fullTestSuite: { lastPassedAt: null, commitsSince: 40, snoozedUntil: "", dismissed: false } };
  expect(menu.suiteDue).toBe(true);
  expect(menu.suggested.title).toBe("Full test suite");
  expect(menu.suiteLabel).toBe("No passing run recorded");
  expect(mount(Vibe64PassesMenu, { passes: state, blockedReason: "The assistant is working." }).runBlocked, "only while the chat is idle").toBe(true);
});
