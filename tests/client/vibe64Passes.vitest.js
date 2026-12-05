import { createRenderer, nextTick, ref, ssrContextKey } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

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

it("each pass offers Genesis's Deep run with its size, sends it verbatim and says what it costs", async () => {
  const { state, send } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  for (const pass of menu.list) {
    const deep = pass.runs.find(({ id }) => id === "deep");
    expect(deep.label).toBe("Deep (212 files, 18,450 lines)");
    await menu.start(pass, deep);
    expect(send).toHaveBeenLastCalledWith({ message: deep.request, genesisTask: pass.id, passRun: "deep", submissionKind: "send" });
  }
  expect(send.mock.calls.find(([input]) => input.genesisTask === "security-pass")[0].message).toBe("Security pass the whole app deeply.");
  expect(menu.DEEP_NOTE).toBe("Deep reads every file: much slower, and it uses far more of your AI's allowance.");
  expect(menu.runHint(menu.list[0].runs.find(({ id }) => id === "deep"))).toBe(`Deep (212 files, 18,450 lines). ${menu.DEEP_NOTE}`);
});

it("Several passes runs the ticked passes in Genesis's order, with one run all of them offer; nothing ticked sends nothing", async () => {
  const quality = GENESIS_PASSES.find(({ id }) => id === "quality-pass");
  const since = { id: "since-last", label: "Since last completed (abc1234, 3 commits)", request: "Quality pass: the changes since commit abc1234, judged against the whole app." };
  mocks.resource.data.value.passes = listed({ "quality-pass": { lastRun: new Date().toISOString(), runs: [...quality.runs, since] } });
  const { state, send } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  expect(menu.ticked, "none until the person ticks them").toEqual([]);
  expect(menu.SERIES_NOTE).toBe("Tick passes, then choose one run for all of them. They run one after another in one request.");
  expect(state.order.value).toEqual(GENESIS_MASTER_PASS.passes);
  menu.ticked = ["quality-pass"];
  expect(menu.seriesRuns.map(({ id }) => id)).toEqual(["whole", "since-last", "deep"]);
  menu.ticked = ["deslop", "ux-pass", "quality-pass"];
  expect(menu.seriesRuns.map(({ id }) => id), "Since last completed only when every ticked pass offers it").toEqual(["whole", "deep"]);
  menu.opened = true;
  await menu.startSeries("deep");
  expect(send).toHaveBeenLastCalledWith({ message: "Run Quality pass, User experience pass and Deslop deeply.",
    passes: ["quality-pass", "ux-pass", "deslop"], passRun: "deep", submissionKind: "send" });
  expect(menu.opened).toBe(false);
  expect(seriesMessage(["Review"], "since-last")).toBe("Run Review since their last completed run.");
  expect(seriesMessage(["Review", "Data pass"], "whole")).toBe("Run Review and Data pass on the whole app.");
  send.mockClear();
  menu.ticked = [];
  await menu.startSeries("whole");
  expect(await state.runSeries([], "whole")).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it("the UI masterclass pass and the Visual identity run only when a person names them: from their own row, never in Run several", () => {
  for (const identity of [GENESIS_PASSES.find(({ id }) => id === "identity-pass"), EARLIER_GENESIS_IDENTITY_PASS]) {
    const master = identity.recommend.when === "on-request" ? GENESIS_MASTER_PASS : EARLIER_GENESIS_MASTER_PASS;
    mocks.resource.data.value = { ok: true, master: { passes: master.passes }, markDone: {}, recommendation: "",
      passes: [...listed({ "identity-pass": identity }), { ...GENESIS_UI_MASTERCLASS_PASS, commitsSince: 12, snoozedUntil: "", dismissed: false }] };
    const { state } = passes();
    const menu = mount(Vibe64PassesMenu, { passes: state });
    expect(menu.list.filter(menu.onlyWhenNamed).map(({ id }) => id)).toEqual(["identity-pass", "ui-masterclass-pass"]);
    expect(menu.ONLY_WHEN_NAMED_NOTE).toBe("Runs only when you ask for it by name: never in Run several.");
    for (const id of ["identity-pass", "ui-masterclass-pass"]) {
      expect(menu.list.find((pass) => pass.id === id).runs.map((passRun) => passRun.id), "its own row runs it").toEqual(["whole", "deep"]);
    }
    expect(menu.runnable, "Run several runs Genesis's Master pass order, which leaves them out").toEqual(GENESIS_MASTER_PASS.passes);
  }
});

it("no pass runs after a plan: the menu has no After a plan or Deeply, and the plan's Continue only continues the plan", async () => {
  const { state, send } = passes();
  const menu = mount(Vibe64PassesMenu, { passes: state });
  expect(Object.keys(menu).filter((key) => /afterPlan|deeply|planLine|plansPasses/iu.test(key))).toEqual([]);
  await state.planContinue();
  expect(send).toHaveBeenLastCalledWith({ message: "Continue the plan.", passAction: "continue", submissionKind: "send" });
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

it("a suggestion offers the pass's ordinary runs; its deep run stays in Passes beside its cost", () => {
  mocks.resource.data.value = { ok: true, recommendation: "quality-pass", master: null,
    passes: listed({ "quality-pass": { lastRun: new Date(Date.now() - 18 * 24 * 60 * 60 * 1000).toISOString(), commitsSince: 42 } }) };
  const { state } = passes();
  const suggestion = mount(Vibe64PassSuggestion, { passes: state, pass: state.recommendation.value });
  expect(state.recommendation.value.runs.map(({ id }) => id)).toEqual(["whole", "deep"]);
  expect(suggestion.runs.map(({ id }) => id)).toEqual(["whole"]);
  expect(state.order.value, "a read without Genesis's order keeps its list order, without the Visual identity, run only when named")
    .toEqual(GENESIS_PASSES.filter(({ id }) => id !== "identity-pass").map(({ id }) => id));
});
