import { readFileSync } from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The plan view's Queued tab, driven through the plan view that holds it as the person meets it: the plans waiting after
// the current one, in order, with who queued each, when and from where; Read, Move up, Move down (not past either end)
// and Remove after a confirmation naming the plan; Resume queue while the queue is paused or nothing is current; an empty
// state, a loading state and a failed read's Retry; only the owner's controls; compact rows; and the next queued plan
// for the chat's line. The views render without Vuetify, so each Vuetify element stays a plain node carrying its props,
// which a test reads and calls as the person's input would.
const mocks = vi.hoisted(() => ({ summary: null, plan: null, compact: null, request: vi.fn(), report: vi.fn() }));
// A child the Queued tab doesn't need: a plain node with the sections it was given.
const stub = vi.hoisted(() => async (tag) => {
  const { defineComponent, h } = await import("vue");
  return { default: defineComponent({ name: tag, inheritAttrs: false, props: { sections: { type: Array, default: () => [] } },
    setup: (props) => () => h(tag, { sections: props.sections }) }) };
});
vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", () => ({
  useEndpointResource: (options) => (options.readQuery?.summary ? mocks.summary : mocks.plan)
}));
vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({ useRealtimeEvent() {} }));
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({ getHttpWebClient: () => ({ request: mocks.request }) }));
vi.mock("@jskit-ai/shell-web/client/error", () => ({ useShellWebErrorRuntime: () => ({ report: mocks.report }) }));
// The button keeps its pending mark where a test reads it.
vi.mock("@jskit-ai/shell-web/client/directives/vPending", () => ({ vPending: {
  mounted(element, { value }) { element.props.pending = value; },
  updated(element, { value }) { element.props.pending = value; }
} }));
vi.mock("vuetify", () => ({ useDisplay: () => ({ xs: mocks.compact }) }));
vi.mock("@/composables/useVibe64ProjectScope.js", () => ({ useVibe64ProjectSlug: () => ({ value: "fixture" }) }));
vi.mock("../../src/components/studio/vibe64-session/Vibe64WorkPlanSections.vue", () => stub("work-plan-sections"));

import WorkPlan from "../../src/components/studio/vibe64-session/Vibe64WorkPlan.vue";
import WorkPlanQueue from "../../src/components/studio/vibe64-session/Vibe64WorkPlanQueue.vue";
import { VIBE64_ASSISTANT_VIEWER_KEY, VIBE64_COLLEAGUE_PLAN_KEY } from "../../src/lib/vibe64AssistantHost.js";
import { workPlanStatusLine } from "../../packages/vibe64-terminals/src/shared/assistantWorkPlan.js";

// Vitest compiles components for server rendering; each gets the client render function its template compiles to.
for (const [component, file] of [[WorkPlan, "Vibe64WorkPlan.vue"], [WorkPlanQueue, "Vibe64WorkPlanQueue.vue"]]) {
  const filename = new URL(`../../src/components/studio/vibe64-session/${file}`, import.meta.url).pathname;
  const { descriptor } = parse(readFileSync(filename, "utf8"), { filename });
  const { bindings } = compileScript(descriptor, { id: file });
  component.render = new Function("Vue", compile(descriptor.template.content, {
    bindingMetadata: bindings, mode: "function", prefixIdentifiers: true
  }).code)(Vue);
}

// The control the views last gave keyboard focus.
let focused = null;
/** A renderer whose nodes are plain objects: an element keeps its tag, props and children, and takes focus. */
function treeRenderer() {
  const node = (fields) => ({ children: [], parent: null, props: {}, ...fields });
  return Vue.createRenderer({
    createComment: (text) => node({ comment: text }),
    createElement: (tag) => node({ tag, focus() { focused = this; } }),
    createText: (text) => node({ text }),
    insert(child, parent, anchor) {
      child.parent?.children.splice(child.parent.children.indexOf(child), 1);
      const at = anchor ? parent.children.indexOf(anchor) : -1;
      parent.children.splice(at < 0 ? parent.children.length : at, 0, child);
      child.parent = parent;
    },
    nextSibling: (child) => child.parent?.children[child.parent.children.indexOf(child) + 1] ?? null,
    parentNode: (child) => child.parent,
    // Kept by their camelCase names, as a component's props are, however the template spells them.
    patchProp(element, key, _previous, next) { element.props[Vue.camelize(key)] = next; },
    remove(child) {
      child.parent?.children.splice(child.parent.children.indexOf(child), 1);
      child.parent = null;
    },
    setElementText(element, text) { element.children = [node({ text, parent: element })]; },
    setText(textNode, text) { textNode.text = text; }
  });
}
// The Vuetify components a test reaches as components: those whose named slots (a row's actions, a menu's or a tooltip's
// activator) hold controls, and those the views give focus through their element ($el). Each draws every slot it is
// given, a named one under a v-slot node, and an activator's props carry the overlay's ref, as Vuetify's do.
const SLOTTED = ["v-btn", "v-list", "v-list-item", "v-menu", "v-tooltip"];
const slotted = (tag) => Vue.defineComponent({ name: tag, inheritAttrs: false, setup: (_props, { attrs, slots }) => () =>
  Vue.h(tag, attrs, Object.entries(slots).map(([name, slot]) => name === "default" ? slot() : Vue.h("v-slot", { name }, slot({ props: { ref: () => {} } })))) });

const all = (root) => [root, ...root.children.flatMap(all)];
const textOf = (element) => all(element).map((one) => one.text ?? "").join("").replace(/\s+/gu, " ").trim();
const byTestId = (root, id) => all(root).filter((one) => one.props.dataTestid === id);
const named = (root, label) => all(root).find((one) => one.tag === "v-btn" && one.props.ariaLabel === label);
const saying = (root, text) => all(root).find((one) => one.tag === "v-btn" && textOf(one) === text);
const rowButtons = (root) => all(root).filter((one) => one.tag === "v-btn" && /^(Read|Move|Remove|Actions for) /u.test(one.props.ariaLabel || ""));
const titles = (root) => byTestId(root, "vibe64-plan-queue-title").map(textOf);
const dialog = (root) => byTestId(root, "vibe64-plan-queue-remove-dialog")[0];
/** The person's press of a control, and Vue's update after it. */
async function click(element) {
  await element.props.onClick();
  await Vue.nextTick();
}
/** Waits for a condition the press leads to (a request answered, a view drawn), failing with the assertion's own message. */
async function until(condition) {
  await vi.waitFor(condition);
  await Vue.nextTick();
}

const NOW = Date.parse("2026-12-22T10:00:00.000Z");
const minutesAgo = (minutes) => new Date(NOW - minutes * 60_000).toISOString();
const ids = ["a", "b", "c"].map((letter) => `${letter.repeat(8)}-${letter.repeat(4)}-4${letter.repeat(3)}-8${letter.repeat(3)}-${letter.repeat(12)}`);
const entries = [
  { id: ids[0], title: "Registers, part 2", queuedAt: minutesAgo(5), queuedBy: { id: "katia", name: "Katia" },
    from: { projectSlug: "shop", sessionId: "planning-1", sessionName: "Planning" } },
  { id: ids[1], title: "Registers, part 3", queuedAt: minutesAgo(2), queuedBy: { id: "owner", name: "Ana" }, from: null },
  { id: ids[2], title: "Registers, part 4", queuedAt: minutesAgo(1), queuedBy: { id: "owner", name: "Ana" }, from: null }
];
const queue = (fields = {}) => ({ entries, paused: false, reason: "", ...fields });
const ENDPOINT = "/api/projects/fixture/sessions/one/work-plan";
const summary = (fields = {}) => ({ available: false, current: null, history: [], queue: queue(), ...fields });
// A plan being built: the current plan.
const CURRENT = { status: "active", revision: "plan-1", progressRevision: "" };
const ARCHIVED = { id: "archived-1", title: "Contact threads", archivedAt: minutesAgo(60), status: "completed" };
const QUEUED_TEXT = "# Registers, part 2\n\nWhat it does.\n\n- [ ] 1. First part\n  Depends on: none\n";

let app;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  app?.unmount();
  app = null;
  focused = null;
  mocks.request.mockReset();
  mocks.report.mockReset();
  vi.useRealTimers();
});

const resource = (data) => ({ data: Vue.ref(data), loadError: Vue.ref(""), isFetching: Vue.ref(false), reload: vi.fn(async () => {}) });
/**
 * The plan view as the chat mounts it, over a summary read that returns `data`; `canChangeQueue` is whether the viewer
 * owns Main chat, `compact` whether the window is compact.
 */
async function mountPlan(data, { canChangeQueue = true, compact = false } = {}) {
  mocks.summary = resource(data);
  mocks.plan = resource(null);
  mocks.compact = Vue.ref(compact);
  const root = { children: [], parent: null, props: {}, tag: "root" };
  const view = Vue.ref();
  const colleague = Vue.shallowRef(null);
  app = treeRenderer().createApp({ render: () => Vue.h(WorkPlan, { active: true, session: { sessionId: "one" },
    sessionsApiPath: "/api/projects/fixture/sessions", canChangeQueue, ref: view }) });
  app.config.warnHandler = () => {};
  // The server-compiled setup records its module in the render's context.
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.provide(VIBE64_ASSISTANT_VIEWER_KEY, Vue.ref({ actorKey: "local" }));
  app.provide(VIBE64_COLLEAGUE_PLAN_KEY, colleague);
  for (const tag of SLOTTED) app.component(tag, slotted(tag));
  app.mount(root);
  await Vue.nextTick();
  return { root, colleague, summary: mocks.summary, exposed: () => view.value };
}
const tabs = (root) => all(root).find((one) => one.tag === "v-tabs" && one.props.ariaLabel === "Plan views");
const planButton = (root) => all(root).find((one) => one.tag === "v-btn" && /^View (active plan|plan and history)$/u.test(one.props.ariaLabel || ""));
/** The person opens the plan and chooses its Queued tab. */
async function openQueued(root) {
  await click(planButton(root));
  tabs(root).props["onUpdate:modelValue"]("queued");
  await Vue.nextTick();
}

it("lists the queued plans in order, each with who queued it, when and the session it came from, as the clock moves on", async () => {
  const { root } = await mountPlan(summary());
  await openQueued(root);
  expect(titles(root)).toEqual(["Registers, part 2", "Registers, part 3", "Registers, part 4"]);
  expect(all(root).some((one) => one.tag === "v-list" && one.props.ariaLabel === "Queued plans")).toBe(true);
  const rows = byTestId(root, "vibe64-plan-queue-row");
  expect(rows.map((row) => textOf(byTestId(row, "vibe64-plan-queue-queued-by")[0])))
    .toEqual(["queued by Katia 5 min ago", "queued by Ana 2 min ago", "queued by Ana 1 min ago"]);
  expect(rows.map((row) => byTestId(row, "vibe64-plan-queue-from").map(textOf))).toEqual([["from Planning"], [], []]);
  // Each row has its icon, and its Read, Move up, Move down and Remove, named for its plan.
  expect(rows.map((row) => row.props.prependIcon)).toEqual(["$schedule", "$schedule", "$schedule"]);
  for (const { title } of entries) {
    for (const label of [`Read ${title}`, `Move ${title} up`, `Move ${title} down`, `Remove ${title}`]) expect(named(root, label), label).toBeTruthy();
  }
  // The plan view's one clock moves each line on.
  vi.advanceTimersByTime(3 * 60_000);
  await Vue.nextTick();
  expect(textOf(byTestId(root, "vibe64-plan-queue-queued-by")[0])).toBe("queued by Katia 8 min ago");
});

it("never moves a plan past either end, and while a request runs every control reads pending, keeping its focus", async () => {
  const { root } = await mountPlan(summary());
  await openQueued(root);
  const disabled = (label) => Boolean(named(root, label).props.disabled);
  // The ends read pending, never disabled: a plan moved to an end keeps its button, and that button its focus.
  const pending = (label) => named(root, label).props.pending === true;
  expect(["2 up", "2 down", "3 up", "3 down", "4 up", "4 down"].map((which) => pending(`Move Registers, part ${which}`))).toEqual([true, false, false, false, false, true]);
  expect(rowButtons(root).filter((one) => one.props.disabled).map((one) => one.props.ariaLabel)).toEqual([]);
  expect([disabled("Read Registers, part 2"), disabled("Remove Registers, part 2")]).toEqual([false, false]);
  let answer;
  mocks.request.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  await click(named(root, "Move Registers, part 3 up"));
  const controls = rowButtons(root);
  expect(controls).toHaveLength(12);
  expect(controls.filter((one) => one.props.pending !== true).map((one) => one.props.ariaLabel)).toEqual([]);
  // Pending, never disabled, the two ends included, so focus stays on the pressed button.
  expect(controls.filter((one) => one.props.disabled).map((one) => one.props.ariaLabel)).toEqual([]);
  // A second press starts nothing while the first runs.
  await click(named(root, "Move Registers, part 4 up"));
  expect(mocks.request).toHaveBeenCalledTimes(1);
  answer({ ok: true, moved: true });
  await until(() => expect(rowButtons(root).filter((one) => one.props.pending).map((one) => one.props.ariaLabel))
    .toEqual(["Move Registers, part 2 up", "Move Registers, part 4 down"]));
});

it("keeps the pressed button, pending and never disabled, once its plan has moved to an end", async () => {
  const { root, summary: read } = await mountPlan(summary());
  await openQueued(root);
  const pressed = named(root, "Move Registers, part 3 up");
  mocks.request.mockResolvedValueOnce({ ok: true, moved: true });
  await click(pressed);
  await until(() => expect(read.reload).toHaveBeenCalledTimes(1));
  read.data.value = summary({ queue: queue({ entries: [entries[1], entries[0], entries[2]] }) });
  await Vue.nextTick();
  expect(titles(root)).toEqual(["Registers, part 3", "Registers, part 2", "Registers, part 4"]);
  const first = named(root, "Move Registers, part 3 up");
  expect(first).toBe(pressed);
  expect([first.props.pending, Boolean(first.props.disabled)]).toEqual([true, false]);
  expect([named(root, "Move Registers, part 2 up").props.pending, named(root, "Move Registers, part 4 down").props.pending]).toEqual([false, true]);
});

it("asks before removing a plan, naming it and, only when it came from one, its session; Cancel removes nothing", async () => {
  const { root, summary: read } = await mountPlan(summary());
  await openQueued(root);
  expect(dialog(root).props.modelValue).toBe(false);
  await click(named(root, "Remove Registers, part 3"));
  expect(dialog(root).props.modelValue).toBe(true);
  expect(textOf(dialog(root))).toContain("Remove “Registers, part 3” from the queue? It will not start.");
  await click(saying(dialog(root), "Cancel"));
  expect(dialog(root).props.modelValue).toBe(false);
  // Cancel gives focus back to the Remove that asked, never to the page.
  expect(focused).toBe(named(root, "Remove Registers, part 3"));
  await click(named(root, "Remove Registers, part 2"));
  expect(textOf(dialog(root))).toContain("Remove “Registers, part 2” from the queue? It will not start, and Planning, the session it came from, is told.");
  // Dismissed (Escape, or a press outside it), it removes nothing either.
  await dialog(root).props["onUpdate:modelValue"](false);
  await Vue.nextTick();
  expect(dialog(root).props.modelValue).toBe(false);
  expect(focused).toBe(named(root, "Remove Registers, part 2"));
  expect(mocks.request).not.toHaveBeenCalled();
  await click(named(root, "Remove Registers, part 2"));
  mocks.request.mockResolvedValueOnce({ ok: true, removed: { id: ids[0], title: entries[0].title }, notice: "Removed “Registers, part 2” from the queue." });
  await click(saying(dialog(root), "Remove"));
  // Removed, the plan's place goes to the next plan's Remove.
  expect(focused).toBe(named(root, "Remove Registers, part 3"));
  await until(() => expect(read.reload).toHaveBeenCalledTimes(1));
  expect(mocks.request).toHaveBeenCalledTimes(1);
  expect(mocks.request).toHaveBeenLastCalledWith(`${ENDPOINT}/queue/${ids[0]}`, { method: "DELETE" });
  expect(dialog(root).props.modelValue).toBe(false);
  expect(read.reload).toHaveBeenCalledTimes(1);
  expect(textOf(all(root).find((one) => one.props.role === "status"))).toBe("Removed “Registers, part 2” from the queue.");
});

it("shows a paused queue's reason with Resume queue, which says Resuming… while it runs, keeping its focus", async () => {
  const reason = "Ana paused Contact threads";
  const { root, summary: read } = await mountPlan(summary({ available: true, current: CURRENT, queue: queue({ paused: true, reason }) }));
  await openQueued(root);
  const paused = () => byTestId(root, "vibe64-plan-queue-paused")[0];
  expect(paused().props).toMatchObject({ type: "warning", variant: "tonal", icon: "$pause" });
  expect(textOf(paused())).toContain("The queue is paused");
  expect(textOf(paused())).toContain(reason);
  let answer;
  mocks.request.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  await click(saying(paused(), "Resume queue"));
  expect(mocks.request).toHaveBeenLastCalledWith(`${ENDPOINT}/queue/resume`, { method: "POST", body: {} });
  const resuming = saying(paused(), "Resuming…");
  expect([resuming.props.pending, Boolean(resuming.props.disabled)]).toEqual([true, false]);
  expect(saying(paused(), "Resume queue")).toBe(undefined);
  answer({ ok: true, started: false, paused: false, reason: "", notice: "The queue runs again: its next plan starts once the current plan is completed." });
  await until(() => expect(read.reload).toHaveBeenCalledTimes(1));
  expect(saying(paused(), "Resume queue").props.pending).toBe(false);
  // An unpaused queue beside a current plan shows no state at all.
  read.data.value = summary({ available: true, current: CURRENT });
  await Vue.nextTick();
  expect([byTestId(root, "vibe64-plan-queue-paused"), byTestId(root, "vibe64-plan-queue-idle")]).toEqual([[], []]);
});

it("offers Resume queue whenever plans wait and no plan is current, as after a plan archived by hand, though nothing paused it", async () => {
  const { root, summary: read } = await mountPlan(summary());
  await openQueued(root);
  const idle = () => byTestId(root, "vibe64-plan-queue-idle")[0];
  expect(idle().props).toMatchObject({ type: "info", variant: "tonal" });
  expect(textOf(idle())).toContain("Nothing is building");
  expect(textOf(idle())).toContain("Resume queue starts “Registers, part 2”.");
  mocks.request.mockResolvedValueOnce({ ok: true, started: true, entry: { id: ids[0], title: entries[0].title }, paused: false, reason: "" });
  await click(saying(idle(), "Resume queue"));
  await until(() => expect(read.reload).toHaveBeenCalledTimes(1));
  expect(mocks.request).toHaveBeenLastCalledWith(`${ENDPOINT}/queue/resume`, { method: "POST", body: {} });
});

it("shows nothing for a paused queue with no plans: no state, no Resume queue, and no plan button for it alone", async () => {
  const reason = "Ana paused Contact threads";
  const { root, summary: read } = await mountPlan(summary({ queue: queue({ entries: [], paused: true, reason }) }));
  expect(planButton(root)).toBe(undefined);
  read.data.value = summary({ history: [ARCHIVED], queue: queue({ entries: [], paused: true, reason }) });
  await Vue.nextTick();
  await openQueued(root);
  expect(byTestId(root, "vibe64-plan-queue-paused")).toEqual([]);
  expect(textOf(root)).not.toContain(reason);
  expect(byTestId(root, "vibe64-plan-queue-empty")).toHaveLength(1);
});

it("says how plans get queued when none is, keeps the list's place while it loads, and shows a failed read with Retry", async () => {
  const { root, summary: read } = await mountPlan(summary({ history: [ARCHIVED], queue: queue({ entries: [] }) }));
  await openQueued(root);
  expect(textOf(byTestId(root, "vibe64-plan-queue-empty")[0]))
    .toContain("No plans are queued. Ask for a plan while another is building, or queue one from another session.");
  expect(byTestId(root, "vibe64-plan-queue-row")).toEqual([]);
  const loading = () => all(root).find((one) => one.props.ariaLabel === "Loading queued plans");
  expect(loading()).toBe(undefined);
  // Read again and not answered yet: the list's place is kept.
  read.data.value = null;
  await Vue.nextTick();
  expect(loading()?.tag).toBe("v-skeleton-loader");
  expect(textOf(root)).not.toContain("No plans are queued");
  // The read failed: why, with Retry, never a skeleton that never ends.
  read.loadError.value = "The plan could not be loaded.";
  await Vue.nextTick();
  const error = byTestId(root, "vibe64-plan-queue-error")[0];
  expect(textOf(error)).toContain("The plan could not be loaded.");
  expect(loading()).toBe(undefined);
  await click(saying(error, "Retry"));
  expect(read.reload).toHaveBeenCalledTimes(1);
});

// History lists the archived plans of the plan read the dialog starts when it opens: until that read answers, or after it
// failed, the list is unknown, and is never said to be empty.
it("keeps the history's place while the plan loads, and never says no plans are archived beside a failed read", async () => {
  const { root } = await mountPlan(summary({ history: [ARCHIVED], queue: queue({ entries: [] }) }));
  await click(planButton(root));
  expect(tabs(root).props.modelValue).toBe("history");
  const noPlans = () => textOf(root).includes("No archived plans");
  const loading = () => all(root).find((one) => one.props.ariaLabel === "Loading plan");
  expect(loading()?.tag).toBe("v-skeleton-loader");
  expect(noPlans()).toBe(false);

  // The read failed: why, with Retry, and nothing says the history is empty.
  mocks.plan.loadError.value = "The plan could not be loaded.";
  await Vue.nextTick();
  expect(textOf(root)).toContain("The plan could not be loaded.");
  expect(loading()).toBe(undefined);
  expect(noPlans()).toBe(false);

  // Read at last: an empty history is said, a listed one is shown.
  mocks.plan.loadError.value = "";
  mocks.plan.data.value = { available: false, history: [], text: "", progressText: "" };
  await Vue.nextTick();
  expect(noPlans()).toBe(true);
  expect(loading()).toBe(undefined);
  mocks.plan.data.value = { available: false, history: [ARCHIVED], text: "", progressText: "" };
  await Vue.nextTick();
  expect(noPlans()).toBe(false);
  expect(textOf(root)).toContain("Contact threads");
});

it("moves, removes and resumes through the queue's routes, reading the plan again after each", async () => {
  const { root, summary: read } = await mountPlan(summary({ queue: queue({ paused: true, reason: "Ana paused Contact threads" }) }));
  await openQueued(root);
  mocks.request.mockResolvedValueOnce({ ok: true, moved: true });
  await click(named(root, "Move Registers, part 4 up"));
  await until(() => expect(read.reload).toHaveBeenCalledTimes(1));
  expect(mocks.request).toHaveBeenLastCalledWith(`${ENDPOINT}/queue/${ids[2]}/move`, { method: "POST", body: { direction: "up" } });
  mocks.request.mockResolvedValueOnce({ ok: true, moved: true });
  await click(named(root, "Move Registers, part 2 down"));
  await until(() => expect(read.reload).toHaveBeenCalledTimes(2));
  expect(mocks.request).toHaveBeenLastCalledWith(`${ENDPOINT}/queue/${ids[0]}/move`, { method: "POST", body: { direction: "down" } });
  mocks.request.mockResolvedValueOnce({ ok: true, removed: { id: ids[1], title: entries[1].title }, notice: "Removed “Registers, part 3” from the queue." });
  await click(named(root, "Remove Registers, part 3"));
  await click(saying(dialog(root), "Remove"));
  await until(() => expect(read.reload).toHaveBeenCalledTimes(3));
  expect(mocks.request).toHaveBeenLastCalledWith(`${ENDPOINT}/queue/${ids[1]}`, { method: "DELETE" });
  mocks.request.mockResolvedValueOnce({ ok: true, started: true, entry: { id: ids[0], title: entries[0].title }, paused: false, reason: "",
    notice: "Starting the next queued plan: Registers, part 2." });
  await click(saying(byTestId(root, "vibe64-plan-queue-paused")[0], "Resume queue"));
  await until(() => expect(read.reload).toHaveBeenCalledTimes(4));
  expect(mocks.request).toHaveBeenLastCalledWith(`${ENDPOINT}/queue/resume`, { method: "POST", body: {} });
  expect(textOf(all(root).find((one) => one.props.role === "status"))).toBe("Starting the next queued plan: Registers, part 2.");
  expect(mocks.report).not.toHaveBeenCalled();
});

it("reports a refused queue request through the shared action feedback, reads the queue again, and lets the person try again", async () => {
  const { root, summary: read } = await mountPlan(summary({ queue: queue({ paused: true, reason: "A turn was running" }) }));
  await openQueued(root);
  const error = "A request of this chat is under way: choose Resume queue once it ends. Nothing changed.";
  mocks.request.mockResolvedValueOnce({ ok: false, code: "vibe64_assistant_plan_queue_resume_busy", error });
  await click(saying(byTestId(root, "vibe64-plan-queue-paused")[0], "Resume queue"));
  await until(() => {
    expect(mocks.report).toHaveBeenCalledWith(expect.objectContaining({
      source: "vibe64.work-plan.queue", intent: "action-feedback", severity: "error", message: error
    }));
    // The queue may have changed under the refused request: it is read again.
    expect(read.reload).toHaveBeenCalledTimes(1);
  });
  expect(saying(byTestId(root, "vibe64-plan-queue-paused")[0], "Resume queue").props.pending).toBe(false);
  mocks.request.mockResolvedValueOnce({ ok: false, code: "vibe64_work_plan_queue_entry_missing",
    error: "That plan is no longer in the queue: it has started or was removed. Read the plan again." });
  await click(named(root, "Move Registers, part 3 up"));
  await until(() => {
    expect(mocks.report).toHaveBeenCalledTimes(2);
    expect(read.reload).toHaveBeenCalledTimes(2);
  });
});

it("reads a queued plan's whole text, read only, as History shows an archived plan", async () => {
  const { root, summary: read } = await mountPlan(summary());
  await openQueued(root);
  mocks.request.mockResolvedValueOnce({ ok: true, queued: { ...entries[0], text: QUEUED_TEXT } });
  await click(named(root, "Read Registers, part 2"));
  await until(() => expect(textOf(root)).toContain("Queued · read-only"));
  expect(mocks.request).toHaveBeenLastCalledWith(`${ENDPOINT}?queueId=${ids[0]}`);
  expect(read.reload).not.toHaveBeenCalled();
  expect(byTestId(root, "vibe64-plan-queue-row")).toEqual([]);
  const sections = all(root).find((one) => one.tag === "work-plan-sections").props.sections;
  expect(sections.filter((row) => row.checked !== undefined).map((row) => row.checked)).toEqual([false]);
  expect(textOf(root)).toContain("Queued · read-only");
  expect(textOf(root)).toContain("Queued by Katia 5 min ago · from Planning");
  // A plan that leaves the queue (it started, or was removed) is read no more: the list shows again.
  read.data.value = summary({ queue: queue({ entries: entries.slice(1) }) });
  await Vue.nextTick();
  await Vue.nextTick();
  expect(titles(root)).toEqual(["Registers, part 3", "Registers, part 4"]);
});

it("at compact width Read, Move up, Move down and Remove sit in the row's menu, and the row holds no control around it", async () => {
  const { root, summary: read } = await mountPlan(summary(), { compact: true });
  await openQueued(root);
  const [first, second] = byTestId(root, "vibe64-plan-queue-row");
  // The row is no button itself: its menu's button would be a control inside a control.
  expect([Boolean(second.props.link), second.props.role, second.props.tabindex, second.props.ariaLabel]).toEqual([false, undefined, undefined, undefined]);
  expect(all(root).filter((one) => one.props.role === "button" && all(one).some((inner) => inner !== one && inner.tag === "v-btn"))).toEqual([]);
  expect(rowButtons(root).map((one) => [one.props.ariaLabel, one.props.icon])).toEqual([
    ["Actions for Registers, part 2", "$moreVert"], ["Actions for Registers, part 3", "$moreVert"], ["Actions for Registers, part 4", "$moreVert"]
  ]);
  const items = (row) => all(row).filter((one) => one.tag === "v-list-item" && one.props.title);
  // An end's item reads pending, never disabled, as the wide buttons do.
  expect(items(first).map((one) => [one.props.title, one.props.pending === true, Boolean(one.props.disabled)]))
    .toEqual([["Read", false, false], ["Move up", true, false], ["Move down", false, false], ["Remove", false, false]]);
  expect(items(second).map((one) => [one.props.title, one.props.pending === true, Boolean(one.props.disabled)]))
    .toEqual([["Read", false, false], ["Move up", false, false], ["Move down", false, false], ["Remove", false, false]]);
  mocks.request.mockResolvedValueOnce({ ok: true, moved: true });
  await click(items(second)[2]);
  await until(() => expect(read.reload).toHaveBeenCalledTimes(1));
  expect(mocks.request).toHaveBeenLastCalledWith(`${ENDPOINT}/queue/${ids[1]}/move`, { method: "POST", body: { direction: "down" } });
  await click(items(byTestId(root, "vibe64-plan-queue-row")[1])[3]);
  expect(dialog(root).props.modelValue).toBe(true);
  expect(textOf(dialog(root))).toContain("Remove “Registers, part 3” from the queue?");
  await click(saying(dialog(root), "Cancel"));
  // Cancel gives focus back to the menu's button that asked.
  expect(focused).toBe(named(root, "Actions for Registers, part 3"));
  mocks.request.mockResolvedValueOnce({ ok: true, queued: { ...entries[1], text: QUEUED_TEXT.replace("part 2", "part 3") } });
  await click(items(byTestId(root, "vibe64-plan-queue-row")[1])[0]);
  await until(() => expect(textOf(root)).toContain("Queued · read-only"));
  expect(mocks.request).toHaveBeenLastCalledWith(`${ENDPOINT}?queueId=${ids[1]}`);
});

it("shows a member the queue read only: each plan can be read, but nothing moved, removed or resumed", async () => {
  const reason = "Ana paused Contact threads";
  const { root, summary: read } = await mountPlan(summary({ queue: queue({ paused: true, reason }) }), { canChangeQueue: false });
  await openQueued(root);
  expect(rowButtons(root).map((one) => one.props.ariaLabel)).toEqual(entries.map(({ title }) => `Read ${title}`));
  expect(textOf(byTestId(root, "vibe64-plan-queue-paused")[0])).toContain(reason);
  expect(all(root).some((one) => one.tag === "v-btn" && /Resume queue/u.test(textOf(one)))).toBe(false);
  read.data.value = summary();
  await Vue.nextTick();
  expect(textOf(byTestId(root, "vibe64-plan-queue-idle")[0])).toContain("“Registers, part 2” starts once the owner resumes the queue.");
  expect(all(root).some((one) => one.tag === "v-btn" && /Resume queue/u.test(textOf(one)))).toBe(false);
  // A queue paused without a reason names the owner, who alone resumes it, never the member as "you".
  read.data.value = summary({ queue: queue({ paused: true }) });
  await Vue.nextTick();
  expect(textOf(byTestId(root, "vibe64-plan-queue-paused")[0])).toContain("Nothing queued starts until the owner resumes the queue.");
  expect(textOf(root)).not.toContain("until you resume");
  // At compact width a member's row still reads its plan, with no menu.
  app.unmount();
  const compact = await mountPlan(summary(), { canChangeQueue: false, compact: true });
  await openQueued(compact.root);
  expect(rowButtons(compact.root)).toEqual([]);
  expect(byTestId(compact.root, "vibe64-plan-queue-row")[0].props.ariaLabel).toBe("Read Registers, part 2");
});

it("opens on Queued when only queued plans exist, also when Colleague opens the plan", async () => {
  const { root, colleague } = await mountPlan(summary());
  await click(planButton(root));
  expect(tabs(root).props.modelValue).toBe("queued");
  tabs(root).props["onUpdate:modelValue"]("history");
  await Vue.nextTick();
  await colleague.value.openPlan();
  expect(tabs(root).props.modelValue).toBe("queued");
  expect(titles(root)).toEqual(["Registers, part 2", "Registers, part 3", "Registers, part 4"]);
});

it("names the next queued plan for the line above the message box, saying when the queue is paused", async () => {
  const { root, summary: read, exposed } = await mountPlan(summary());
  expect(planButton(root)).toBeTruthy();
  expect(exposed().nextQueued).toEqual({ title: "Registers, part 2", paused: false });
  // With no plan current, only Resume queue starts it, and the line says so.
  expect(workPlanStatusLine(null, { next: exposed().nextQueued })).toBe("Next: Registers, part 2 · Resume queue starts it");
  const step = { step: "implementation", items: 1, built: 0, tested: 0, working: [{ item: 1, title: "Prove privacy" }], ready: [], blocked: [],
    waiting: [], planState: { schemaVersion: 2, on: true, phase: "building", at: "2026-12-07T09:12:03.000Z" } };
  expect(workPlanStatusLine(step, { next: { title: "Registers, part 2.", paused: false } })).toBe("Plan: working · 0 of 1 built · Next: Registers, part 2");
  expect(workPlanStatusLine(step)).toBe("Plan: working · 0 of 1 built");
  read.data.value = summary({ queue: queue({ paused: true, reason: "Ana paused Contact threads" }) });
  await Vue.nextTick();
  expect(exposed().nextQueued).toEqual({ title: "Registers, part 2", paused: true });
  expect(workPlanStatusLine(null, { next: exposed().nextQueued })).toBe("Next: Registers, part 2 (paused)");
  read.data.value = summary({ queue: queue({ entries: [] }) });
  await Vue.nextTick();
  expect(exposed().nextQueued).toBe(null);
  expect(planButton(root)).toBe(undefined);
});
