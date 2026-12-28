import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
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
  GENESIS_UI_MASTERCLASS_PASS,
  deepPassRuns
} from "../fixtures/genesisPasses.js";
import { runKey, seriesMessage, useVibe64Passes } from "../../src/composables/useVibe64Passes.js";
import Vibe64PassesMenu from "../../src/components/studio/vibe64-session/Vibe64PassesMenu.vue";
import Vibe64PassSuggestion from "../../src/components/studio/vibe64-session/Vibe64PassSuggestion.vue";

const DAY = 24 * 60 * 60 * 1000;
// The server's read: the adapter's passes, with when each last completed in the project and the files changed since, and
// the runs of the Genesis where every pass reads every file: the whole app, and since it last completed once it has.
const listed = (states = {}) => GENESIS_PASSES.map((pass) => {
  const state = { lastRun: null, filesSince: 12, snoozedUntil: "", dismissed: false, ...states[pass.id] };
  return { ...pass, runs: deepPassRuns(pass, state.lastRun ? { commit: "abc1234", commitsSince: 1 } : null), ...state };
});
// When a pass last completed, as the list shows it: date and time in the person's own clock.
const shownTime = (at) => new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(at));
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
    // The order Genesis runs several passes in.
    data: ref({ ok: true, passes: listed(), master: { passes: GENESIS_MASTER_PASS.passes }, recommendation: "" }),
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
  mocks.resource.data.value.passes = listed({ "quality-pass": { lastRun: ran.toISOString(), filesSince: 7 } });
  const { state } = passes();
  expect(mocks.resource.options.path.value).toBe("/api/sessions/session-1/passes");
  expect(state.passes.value.map(({ id, title, description }) => ({ id, title, description })))
    .toEqual(GENESIS_PASSES.map(({ id, title, description }) => ({ id, title, description })));
  const menu = mount(Vibe64PassesMenu, { passes: state });
  expect(menu.list.map(({ title }) => title)).toEqual(GENESIS_PASSES.map(({ title }) => title));
  expect(menu.lastRunLabel(menu.list.find(({ id }) => id === "quality-pass"))).toBe(`Last: ${shownTime(ran)} · 7 files changed since`);
  expect(menu.lastRunLabel(menu.list.find(({ id }) => id === "deslop"))).toBe("Never completed");
  expect(state.unavailable.value, "a read without a reason runs passes").toBe("");
});

// The owner, 13 Dec 2026: every Save folds a session's work into one commit, so "6 commits since" hid about 1,900
// changed files; and two passes completed the same day read alike. A pass shows the files changed since, and when it
// last completed with its time.
it("a completed pass shows its date and time and the files changed since, or no count when Genesis names no commit", () => {
  const morning = new Date(2026, 11, 12, 9, 5);
  const noon = new Date(2026, 11, 12, 12, 40);
  mocks.resource.data.value.passes = listed({
    "quality-pass": { lastRun: morning.toISOString(), filesSince: 1897 },
    "data-pass": { lastRun: noon.toISOString(), filesSince: 1 },
    "security-pass": { lastRun: noon.toISOString(), filesSince: null }
  });
  const { state } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  const label = (id) => menu.lastRunLabel(menu.list.find((pass) => pass.id === id));
  expect(label("quality-pass")).toBe(`Last: ${shownTime(morning)} · ${(1897).toLocaleString()} files changed since`);
  expect(label("data-pass")).toBe(`Last: ${shownTime(noon)} · 1 file changed since`);
  expect(shownTime(morning), "two runs the same day read apart").not.toBe(shownTime(noon));
  expect(label("security-pass"), "a record with no commit to count from: the date, never a count").toBe(`Last: ${shownTime(noon)}`);
});

it("each run Genesis offers sends its own request verbatim to Main chat as the person's message for Genesis's task, naming the run", async () => {
  mocks.resource.data.value.passes = listed({ "quality-pass": { lastRun: new Date().toISOString() } });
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
  expect(send.mock.calls.map(([input]) => input.message)).toEqual(["Quality pass the whole app.",
    "Quality pass: the changes since commit abc1234, judged against the whole app."]);
  expect(starting).toEqual(["quality-pass:whole", "quality-pass:since-last"]);
  expect(runKey(pass, pass.runs[1])).toBe("quality-pass:since-last");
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
    passes: listed({ "quality-pass": { lastRun: new Date(Date.now() - 18 * DAY).toISOString(), filesSince: 1897 } }) };
  const { state, send } = passes();
  expect(state.recommendation.value.id).toBe("quality-pass");
  const suggestion = mount(Vibe64PassSuggestion, { passes: state, pass: state.recommendation.value });
  expect(suggestion.headline).toBe("Your app has changed a lot since Quality pass was last completed. Run it again?");
  expect(suggestion.detail).toBe(`${(1897).toLocaleString()} files changed in 18 days.`);
  await state.snooze(state.recommendation.value);
  expect(mocks.resource.save).toHaveBeenLastCalledWith({ passId: "quality-pass", action: "snooze" },
    { path: "/api/sessions/session-1/passes/recommendation", method: "POST" });
  await state.dismiss(state.recommendation.value);
  expect(mocks.resource.save).toHaveBeenLastCalledWith({ passId: "quality-pass", action: "dismiss" },
    { path: "/api/sessions/session-1/passes/recommendation", method: "POST" });
  expect(mocks.resource.reload).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();

  // A pass never completed counts every file in the app.
  const never = { ...state.passes.value.find(({ id }) => id === "data-pass"), filesSince: 64 };
  const first = mount(Vibe64PassSuggestion, { passes: state, pass: never });
  expect(first.headline).toBe("Data pass has never been completed on this app. Run it?");
  expect(first.detail).toBe("64 files so far.");
});

it("nothing runs a pass by itself: a suggestion, a finished turn and an opened list only read", async () => {
  mocks.resource.data.value = { ok: true, recommendation: "deslop", passes: listed({ deslop: { filesSince: 90 } }) };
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
  const lastRun = new Date().toISOString();
  mocks.resource.data.value.passes = listed({ "quality-pass": { lastRun, filesSince: 3 } });
  const since = mocks.resource.data.value.passes.find(({ id }) => id === "quality-pass").runs[1];
  const { state, send } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  menu.toggle(menu.list.find(({ id }) => id === "quality-pass"));
  menu.opened = true;
  menu.openRun();
  expect([menu.choosing, menu.scope, menu.runTitle, menu.runSubtitle]).toEqual([true, "since-last", "Run Quality pass", ""]);
  expect(menu.sinceLastNote).toBe(`Its changes since ${shownTime(lastRun)} · 3 files changed since.`);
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

// A completed pass whose record names no commit in HEAD's history (a record with only a time, or a commit history no
// longer has) has no since-last run in Genesis's listing, so Since it last ran covers the full codebase: the dialog said
// "Its changes since …" and the run silently read the whole app.
it("Since it last ran says it covers the full codebase for a completed pass Genesis offers no since-last run for", async () => {
  const lastRun = new Date().toISOString();
  mocks.resource.data.value.passes = listed({ "quality-pass": { lastRun, filesSince: null }, "ux-pass": { lastRun } })
    .map((pass) => (pass.id === "quality-pass" ? { ...pass, runs: pass.runs.filter(({ id }) => id === "whole") } : pass));
  const { state, send } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  menu.toggle(menu.list.find(({ id }) => id === "quality-pass"));
  menu.openRun();
  expect(menu.sinceLastNote).toBe("Vibe64 can't tell what changed since it last ran, so this covers the full codebase.");
  await menu.runChosen();
  expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ genesisTask: "quality-pass", passRun: "whole" }));

  menu.selected = ["deslop", "ux-pass", "quality-pass"];
  menu.openRun();
  expect(menu.sinceLastNote).toBe("Each pass covers its changes since it last ran; Deslop never ran and Vibe64 can't tell what "
    + "changed since Quality pass last ran, so they cover the full codebase.");
  menu.selected = ["quality-pass", "deslop"];
  menu.openRun();
  expect(menu.sinceLastNote).toBe("Deslop never ran and Vibe64 can't tell what changed since Quality pass last ran, so they cover "
    + "the full codebase.");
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
  // Passes out of plans, 26 Dec 2026: several passes are one Run, one message; the server queues them.
  expect(send).toHaveBeenCalledTimes(1);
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

// The operator, 23 Dec 2026: every pass selected is the Master pass, and Run sends Genesis's Master pass request with
// genesisTask master-pass, exactly as Colleague sends it, so Vibe64 follows it as a Master pass.
it("every pass selected runs as Genesis's Master pass: Run sends its request with genesisTask master-pass, as Colleague does", async () => {
  const since = { id: "since-last", label: "Since last completed (abc1234, 2 commits)", commit: "abc1234", commitsSince: 2,
    request: "Master pass: the changes since commit abc1234, judged against the whole app." };
  mocks.resource.data.value.master = { ...GENESIS_MASTER_PASS };
  const { state, send } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  menu.toggleAll();
  menu.opened = true;
  menu.openRun();
  expect(menu.runTitle).toBe("Run Master pass");
  expect(menu.runSubtitle).toBe("Review, Test pass, Security pass, Data pass, Quality pass, Speed pass, User experience pass, UI pass and Deslop, one after another.");
  expect(menu.sinceLastNote).toBe("It has never run here, so this covers the full codebase.");
  await menu.runChosen();
  expect(send).toHaveBeenLastCalledWith({ message: "Master pass the whole app.", genesisTask: "master-pass", passRun: "whole", submissionKind: "send" });
  expect(send, "the Master pass is one Run, one message").toHaveBeenCalledTimes(1);
  expect([menu.opened, menu.choosing, menu.selected]).toEqual([false, false, []]);
  // Since its last completed run, once it has one.
  mocks.resource.data.value.master = { ...GENESIS_MASTER_PASS, lastRun: new Date().toISOString(), runs: [...GENESIS_MASTER_PASS.runs, since] };
  menu.toggleAll();
  menu.openRun();
  await menu.runChosen();
  expect(send).toHaveBeenLastCalledWith({ message: since.request, genesisTask: "master-pass", passRun: "since-last", submissionKind: "send" });
  // Fewer than every pass stays a series.
  menu.toggleAll();
  menu.selected = menu.selected.filter((id) => id !== "deslop");
  menu.openRun();
  expect(menu.runTitle).toBe("Run 8 passes");
  await menu.runChosen();
  expect(send.mock.lastCall[0].genesisTask).toBeUndefined();
  expect(send.mock.lastCall[0].passes).toHaveLength(8);
  // A Genesis with no Master pass to run: every pass runs as a series, as before.
  mocks.resource.data.value.master = { passes: GENESIS_MASTER_PASS.passes };
  menu.toggleAll();
  menu.openRun();
  expect(menu.runTitle).toBe("Run 9 passes");
  await menu.runChosen();
  expect(send.mock.lastCall[0]).toEqual(expect.objectContaining({ passes: GENESIS_MASTER_PASS.passes, passRun: "since-last" }));
});

// The owner (6 Dec 2026): the passes Genesis runs only on request are a different kind, so they get a place of their own,
// and the regular rows show in the order they run (they showed in Genesis's listing order: Deslop, UI pass, Visual
// identity, Quality pass, …).
it("the regular passes show in the order they run, then One-off passes: the Visual identity and the UI masterclass pass, run each from its row, never selected", async () => {
  for (const identity of [GENESIS_PASSES.find(({ id }) => id === "identity-pass"), EARLIER_GENESIS_IDENTITY_PASS]) {
    const master = identity.recommend.when === "on-request" ? GENESIS_MASTER_PASS : EARLIER_GENESIS_MASTER_PASS;
    mocks.resource.data.value = { ok: true, master: { passes: master.passes }, recommendation: "",
      passes: [...listed({ "identity-pass": identity }), { ...GENESIS_UI_MASTERCLASS_PASS, filesSince: 12, snoozedUntil: "", dismissed: false }] };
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

it("no pass runs after a plan: the menu has no After a plan or Deeply, and the plan's Pause and Resume only act on the plan", async () => {
  const { state, send } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  expect(Object.keys(menu).filter((key) => /afterPlan|deeply|planLine|plansPasses/iu.test(key))).toEqual([]);
  // Pause turns the plan off, Resume back on (15 Dec 2026): each the plan's own action, never a pass's.
  await state.planPause();
  expect(send).toHaveBeenLastCalledWith({ message: "Pause", planAction: "pause", submissionKind: "send" });
  await state.planResume();
  expect(send).toHaveBeenLastCalledWith({ message: "Resume", planAction: "resume", submissionKind: "send" });
  // They are the plan's only actions here: the person's message carries a waiting plan on.
  expect(Object.keys(state).filter((key) => /^plan/u.test(key))).toEqual(["planPause", "planResume"]);
});

// The owner, 13 Dec 2026: a plan's Review and Deslop never count as a pass, so Passes has no Mark done, even on a read
// that still offers one.
it("Passes has no Mark done: a plan's Review and Deslop never count as a pass, whatever the read says", () => {
  mocks.resource.data.value.markDone = { review: true, deslop: true };
  const { state } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  expect(Object.keys(state).filter((key) => /mark/iu.test(key))).toEqual([]);
  expect(Object.keys(menu).filter((key) => /mark/iu.test(key))).toEqual([]);
});

it("a suggestion offers one Run, since the pass last completed or the full codebase", () => {
  mocks.resource.data.value = { ok: true, recommendation: "quality-pass", master: null,
    passes: listed({ "quality-pass": { lastRun: new Date(Date.now() - 18 * 24 * 60 * 60 * 1000).toISOString(), filesSince: 42 } }) };
  const { state } = passes();
  const suggestion = mount(Vibe64PassSuggestion, { passes: state, pass: state.recommendation.value });
  expect(state.recommendation.value.runs.map(({ id }) => id)).toEqual(["whole", "since-last"]);
  expect(suggestion.usualRun.id).toBe("since-last");
  const whole = { ...state.recommendation.value, runs: state.recommendation.value.runs.slice(0, 1) };
  expect(mount(Vibe64PassSuggestion, { passes: state, pass: whole }).usualRun.id, "with no since-last run, Run covers the full codebase").toBe("whole");
  expect(state.order.value, "a read without Genesis's order keeps its list order, without the Visual identity, run only when named")
    .toEqual(GENESIS_PASSES.filter(({ id }) => id !== "identity-pass").map(({ id }) => id));
});

// The menu as its template renders it, on a renderer that, as the browser's, sets an element's property only when the
// rendered value changes. Vuetify's widgets are stand-ins; the checkbox keeps Vuetify 4's own rule: a click toggles the
// native tick, and the new value is emitted only when it differs from model-value (VSelectionControl's onInput,
// proxiedModel's setter), so a model-value a click leaves unchanged leaves the native tick wrong.
function renderedMenu(state) {
  const filename = fileURLToPath(new URL("../../src/components/studio/vibe64-session/Vibe64PassesMenu.vue", import.meta.url));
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
  // The owner's choice, 24 Dec 2026: the second choice reads every file again, even for a pass done before.
  expect(menu.text(dialog)).toContain("Read every file again");
  expect(menu.text(dialog)).not.toContain("The full codebase");
});

// The plan's review (23 Dec 2026, its screenshot at 400 px): Run Master pass's dialog cut its list of passes with an
// ellipsis in the card's one-line subtitle, and listed every selected pass, not the passes the Master pass runs.
it("Run Master pass's dialog lists the Master pass's own passes, whole, in text that wraps", async () => {
  const runs = GENESIS_MASTER_PASS.passes.filter((id) => id !== "ux-pass");
  mocks.resource.data.value.master = { ...GENESIS_MASTER_PASS, passes: runs };
  const { state } = passes();
  const menu = renderedMenu(state);
  await nextTick();
  await menu.click(menu.find((node) => node.tag === "input" && node.props["aria-label"] === "Select all passes"));
  menu.find((node) => node.tag === "div" && node.props.color === "primary" && menu.text(node) === "Run").props.onClick({ stopPropagation() {} });
  await nextTick();
  const dialog = menu.find((node) => node.props.role === "dialog");
  expect(dialog.props["aria-label"]).toBe("Run Master pass");
  const card = dialog.children.find((node) => node.props.rounded === "lg");
  expect(card.props.subtitle, "never the card's one-line subtitle, which Vuetify cuts with an ellipsis").toBeFalsy();
  const listed = "Review, Test pass, Security pass, Data pass, Quality pass, Speed pass, UI pass and Deslop, one after another.";
  expect(menu.text(menu.find((node) => node.props.class === "text-body-medium vibe64-passes__run-list"))).toBe(listed);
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
  expect(menu.suiteLabel, "the full test suite keeps a time only, so it counts commits").toBe(`Last passed: ${shownTime(passed)} · 4 commits since`);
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

it("a suggestion left open counts its days on as they pass, without a new read", () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    vi.setSystemTime(new Date(2026, 11, 20, 9, 0));
    const ran = new Date(Date.now() - 2 * DAY - 60 * 60 * 1000);
    mocks.resource.data.value = { ok: true, recommendation: "quality-pass",
      passes: listed({ "quality-pass": { lastRun: ran.toISOString(), filesSince: 40 } }) };
    const { state } = passes();
    const suggestion = mount(Vibe64PassSuggestion, { passes: state, pass: state.recommendation.value });
    expect(suggestion.detail).toBe("40 files changed in 2 days.");
    vi.advanceTimersByTime(23 * 60 * 60 * 1000);
    expect(suggestion.detail).toBe("40 files changed in 3 days.");
  } finally {
    vi.useRealTimers();
  }
});

// Security pass, 24 Dec 2026 (the owner's decision 34): a file the running pass's AI left out on its own waits for the
// person, and Passes is where they decide it: each with Leave out or Add, or all at once, sent as their own request to
// the pass's ledger; the trigger shows a dot meanwhile. Nothing here is sent to the chat.
it("the running pass's files the AI left out wait in Passes for the person's own Leave out or Add", async () => {
  mocks.resource.data.value = { ...mocks.resource.data.value, ledger: {
    pass: "security-pass",
    // The server's ledger as Genesis's pass status gives it (26 Dec 2026): counts, the step, and each waiting
    // file with the reason it was asked out for.
    counts: { total: 6, ticked: 3, leftOut: 1, waiting: 2, unread: 0 },
    step: { n: 1, of: 6, name: "started" },
    waiting: [{ path: "vendor/big.js", reason: "vendored (the AI)" }, { path: "notes.md", reason: "notes (the AI, at the person's word)" }]
  } };
  const { state, send } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  expect(menu.waiting.map(({ path: file }) => file)).toEqual(["vendor/big.js", "notes.md"]);
  expect(menu.waitingCount).toBe(2);
  expect(menu.waitingTitle).toBe("Security pass: 2 files the AI left out wait for you");
  // Each waiting file shows its path and the reason it waits.
  const rendered = renderedMenu(state);
  await nextTick();
  const row = (file) => rendered.text(rendered.find((node) => node.props.class === "vibe64-passes__line vibe64-passes__waiting-file" &&
    rendered.text(node).startsWith(file)));
  expect(row("vendor/big.js")).toMatch(/^vendor\/big\.js\s*vendored \(the AI\)\s*Leave out/u);
  expect(row("notes.md")).toMatch(/^notes\.md\s*notes \(the AI, at the person's word\)\s*Leave out/u);

  // The server answers a decision with { decision, changed, ledger }; Passes reads the list again.
  mocks.resource.save.mockResolvedValueOnce({ decision: "leave-out", changed: ["vendor/big.js"], ledger: null });
  expect(await state.decideFiles(["vendor/big.js"], "leave-out")).toBe(true);
  expect(mocks.resource.save).toHaveBeenLastCalledWith({ pass: "security-pass", decision: "leave-out", files: ["vendor/big.js"] },
    { path: "/api/sessions/session-1/passes/ledger", method: "POST" });
  await state.decideFiles(["vendor/big.js", "notes.md"], "add");
  expect(mocks.resource.save).toHaveBeenLastCalledWith({ pass: "security-pass", decision: "add", files: ["vendor/big.js", "notes.md"] },
    { path: "/api/sessions/session-1/passes/ledger", method: "POST" });
  expect(mocks.resource.reload).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();

  // A refusal is shown; with no pass running, nothing waits and nothing is sent.
  mocks.resource.save.mockResolvedValueOnce({ ok: false, error: "That pass is not running in this session any more." });
  expect(await state.decideFiles(["notes.md"], "leave-out")).toBe(false);
  expect(state.error.value).toBe("That pass is not running in this session any more.");
  mocks.resource.data.value = { ...mocks.resource.data.value, ledger: null };
  expect([menu.waiting, menu.waitingCount]).toEqual([[], 0]);
  expect(await state.decideFiles(["notes.md"], "leave-out")).toBe(false);
  expect(mocks.resource.save).toHaveBeenCalledTimes(3);
});

// Passes out of plans, 26 Dec 2026: a running pass's progress is Genesis's own step, which the server sends from Genesis's
// pass status (Step N of 6, named by its marker); no plan or plan item count says where it is.
it("the running pass shows Genesis's step from the server's status: Step N of 6 and the marker's name", () => {
  const running = (step) => ({ pass: "data-pass", counts: { total: 4, ticked: 4, leftOut: 0, waiting: 0, unread: 0 }, step, waiting: [] });
  mocks.resource.data.value = { ...mocks.resource.data.value, ledger: running({ n: 3, of: 6, name: "fixed" }) };
  const { state } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  expect([menu.runningTitle, menu.runningStep]).toEqual(["Data pass", "Step 3 of 6: Fixed"]);
  const shown = (step) => {
    mocks.resource.data.value = { ...mocks.resource.data.value, ledger: running(step) };
    return menu.runningStep;
  };
  expect(shown({ n: 2, of: 6, name: "read" })).toBe("Step 2 of 6: Read");
  expect(shown({ n: 6, of: 6, name: "finished" })).toBe("Step 6 of 6: Finished");
  // A step Genesis names that this release doesn't know shows as Genesis names it; a status without a step shows none.
  expect(shown({ n: 4, of: 7, name: "checked twice" })).toBe("Step 4 of 7: Checked twice");
  expect(shown(undefined)).toBe("");
  expect(shown({ n: 0, of: 6, name: "read" })).toBe("");
  mocks.resource.data.value = { ...mocks.resource.data.value, ledger: null };
  expect([menu.runningTitle, menu.runningStep]).toEqual(["", ""]);
});

// 26 Dec 2026: only the person stops a pass (the AI's `pass abandon` refuses, naming this): the running pass's row has
// Abandon, which asks first and sends their own request to the session's passes; nothing is sent to the chat.
it("the running pass's Abandon asks first, then sends the person's own Abandon of that pass and reads Passes again", async () => {
  mocks.resource.data.value = { ...mocks.resource.data.value, ledger: {
    pass: "security-pass", counts: { total: 6, ticked: 3, leftOut: 0, waiting: 0, unread: 3 },
    step: { n: 2, of: 6, name: "read" }, waiting: []
  } };
  const { state, send } = passes();
  const menu = renderedMenu(state);
  await nextTick();
  const row = menu.find((node) => node.props.class === "vibe64-passes__line vibe64-passes__running");
  expect(menu.text(row)).toMatch(/^Security pass\s*Step 2 of 6: Read\s*Abandon$/u);
  const button = menu.find((node) => node.props["aria-label"] === "Abandon Security pass");
  expect(button.props.color).toBe("error");
  const dialog = () => menu.find((node) => node.props.role === "dialog" && node.props["aria-label"] === "Abandon Security pass?");
  expect(menu.text(dialog())).toBe("");
  button.props.onClick();
  await nextTick();
  expect(menu.text(dialog())).toContain("isn't recorded as done");
  expect(mocks.resource.save).not.toHaveBeenCalled();

  // Cancel sends nothing; the dialog's Abandon sends it, and closes once it is done.
  const all = (node) => [node, ...node.children.flatMap(all)];
  const inDialog = (label) => all(dialog()).find((node) => node.tag === "div" && menu.text(node) === label && node.props.onClick);
  inDialog("Cancel").props.onClick();
  await nextTick();
  expect(menu.text(dialog())).toBe("");
  button.props.onClick();
  await nextTick();
  const confirm = () => inDialog("Abandon");
  expect(confirm().props.color).toBe("error");
  mocks.resource.save.mockResolvedValueOnce({ ok: false, error: "That pass is not running in this session any more." });
  confirm().props.onClick();
  await vi.waitFor(() => expect(menu.text(dialog())).toContain("That pass is not running in this session any more."));
  mocks.resource.save.mockResolvedValueOnce({ ok: true, abandoned: "security-pass", ledger: null });
  confirm().props.onClick();
  await vi.waitFor(() => expect(menu.text(dialog())).toBe(""));
  expect(mocks.resource.save.mock.calls).toEqual([
    [{ pass: "security-pass" }, { path: "/api/sessions/session-1/passes/abandon", method: "POST" }],
    [{ pass: "security-pass" }, { path: "/api/sessions/session-1/passes/abandon", method: "POST" }]
  ]);
  expect(mocks.resource.reload).toHaveBeenCalledTimes(1);
  expect(send).not.toHaveBeenCalled();

  // With no pass running there is no row and nothing to abandon.
  mocks.resource.data.value = { ...mocks.resource.data.value, ledger: null };
  await nextTick();
  expect(menu.find((node) => node.props.class === "vibe64-passes__line vibe64-passes__running")).toBeUndefined();
  expect(await state.abandon()).toBe(false);
  expect(mocks.resource.save).toHaveBeenCalledTimes(2);
});

// The owner, 26 Dec 2026: passes come out of plans, and Passes says nothing of plans: the menu names none, and the
// composable only carries the chat's plan Pause and Resume (an ordinary plan's, never a pass's).
it("Passes' own words never mention a plan", () => {
  const read = (file) => readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");
  expect(read("../../src/components/studio/vibe64-session/Vibe64PassesMenu.vue")).not.toMatch(/plan/iu);
  const planLines = read("../../src/composables/useVibe64Passes.js").split("\n").filter((line) => /plan/iu.test(line));
  expect(planLines.filter((line) => !/Pause|Resume|pause|resume/u.test(line))).toEqual([]);
});

// The owner, 28 Dec 2026: the panel says how many items the project's passes left for later, the server's count of
// later.md's items (projectPasses.js), in words the person can act on, naming no file they cannot find.
it("the panel counts the items the passes left for later, naming no file", async () => {
  mocks.resource.data.value = { ...mocks.resource.data.value, laterItems: 3 };
  const { state } = passes();
  expect(state.laterItems.value).toBe(3);
  const menu = renderedMenu(state);
  await nextTick();
  const note = menu.find((node) => node.props.role === "status" && /left for later/u.test(menu.text(node)));
  expect(menu.text(note)).toBe("3 items left for later");
});
