import { readFileSync } from "node:fs";
import { createRenderer, nextTick, ssrContextKey } from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ save: vi.fn(), openAccounts: vi.fn() }));
vi.mock("@/lib/vibe64AccountConnectionsDialog.js", () => ({ requestVibe64AccountConnectionsDialog: mocks.openAccounts }));
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({
  useCommand: (options) => ({ run: () => mocks.save(options.buildRawPayload().assistantRouting) })
}));
vi.mock("@local/vibe64-accounts/client", () => ({ ModelRoutingForm: { render: () => null } }));

import Vibe64ChatModeControls from "../../src/components/studio/vibe64-session/Vibe64ChatModeControls.vue";
import { AUTO_SAVE_SETTING, FULL_TEST_SUITE_SETTING, WORK_IN_PARALLEL_SETTING } from "@local/vibe64-runtime/shared/assistantFinishing";

const override = { schema: "vibe64.assistant-selection.v1", engineId: "codex", agentId: "codex",
  modelProviderId: "deepseek", modelId: "deepseek-flash", variantId: "low", catalogRevision: `sha256:${"a".repeat(64)}` };
// The last mounted controls; every mount stays in mounted until the test ends, whatever its assertions did.
let app;
const mounted = [];
function mount(savePreferences, temporary = false, props = {}) {
  app = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ ...Vibe64ChatModeControls, render: () => null }, {
      session: { sessionId: "session-1", metadata: { assistant_routing: JSON.stringify({
        mode: "junior", autoSave: true, override
      }) } }, savePreferences, temporary, ...props
    });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  mounted.push(app);
  return app._instance.setupState;
}
const routing = (preferences) => ({ session: { sessionId: "session-1", metadata: { assistant_routing: JSON.stringify({ autoSave: true, ...preferences }) } } });
beforeEach(() => { mocks.save.mockReset(); mocks.save.mockResolvedValue({ ok: true }); });
afterEach(() => {
  for (const each of mounted.splice(0)) if (each._container?.__vue_app__) each.unmount();
  app = null;
});

for (const temporary of [false, true]) {
  it(`${temporary ? "temporary" : "main"} direct roles retain their custom model; ${temporary ? "no" : "every"} mode offers Automatically save changes`, async () => {
    const state = mount(temporary ? mocks.save : undefined, temporary);
    expect(state.modeLabel).toBe("Junior");
    expect(state.switchesAvailable).toBe(!temporary);
    await state.save("junior");
    expect(mocks.save).toHaveBeenLastCalledWith(temporary ? { mode: "junior", override } : { mode: "junior", autoSave: true, workInParallel: true, fullTestSuite: true, override });
    await state.save("senior");
    expect(mocks.save).toHaveBeenLastCalledWith(temporary ? { mode: "senior" } : { mode: "senior", autoSave: true, workInParallel: true, fullTestSuite: true });
    expect(state.modeLabel).toBe("Senior");
    expect(state.switchesAvailable).toBe(!temporary);
    await state.save("auto");
    expect(state.switchesAvailable).toBe(!temporary);
    expect(mocks.save).toHaveBeenLastCalledWith(temporary ? { mode: "senior" } : { mode: "auto", autoSave: true, workInParallel: true, fullTestSuite: true });
    expect(state.modes.map(({ id }) => id)).toEqual(temporary ? ["custom", "senior", "junior", "fix"] : ["custom", "senior", "junior", "auto"]);
  });
}

it("a failed switch to Auto keeps the direct role and custom model", async () => {
  const state = mount();
  mocks.save.mockRejectedValueOnce(new Error("Connection interrupted."));
  await state.save("auto");
  expect(state.mode).toBe("junior");
  expect(state.modelOverride).toEqual(override);
  expect(state.saveError).toBe("Connection interrupted.");
  await state.save("auto");
  expect(mocks.save).toHaveBeenLastCalledWith({ mode: "auto", autoSave: true, workInParallel: true, fullTestSuite: true });
});

it("turning automatic save off asks first, naming what is lost; Cancel keeps it on", async () => {
  const state = mount(undefined, false, routing({ mode: "senior" }));
  state.changeSetting("autoSave", false);
  expect(state.offConfirm).toBe("autoSave");
  expect(state.shownAutoSave).toBe(false);
  expect(state.shownFullTestSuite).toBe(true);
  expect(state.offConfirmText).toEqual(state.autoSaveText);
  expect(state.autoSaveText).toEqual({
    on: "Automatic save on", offTitle: "Turn off automatic save?", offAction: "Turn off automatic save",
    what: "Automatic save runs Save once a request's work is finished; for a plan, once its Review and Deslop completes it.",
    lost: "Without it, finished work stays only in this session until you choose Save.",
    after: "Archiving a session never saves its work."
  });
  expect(mocks.save).not.toHaveBeenCalled();
  state.offConfirm = "";
  expect(state.autoSave).toBe(true);
  expect(state.shownAutoSave).toBe(true);
  state.changeSetting("autoSave", false);
  await state.confirmOff();
  expect(state.offConfirm).toBe("");
  expect(mocks.save).toHaveBeenLastCalledWith({ mode: "senior", autoSave: false, workInParallel: true, fullTestSuite: true });
  await state.changeSetting("autoSave", true);
  expect(state.offConfirm).toBe("");
  expect(mocks.save).toHaveBeenLastCalledWith({ mode: "senior", autoSave: true, workInParallel: true, fullTestSuite: true });
});

// Run full test suite after plan (8 Dec 2026): on unless the chat turns it off; turning it off asks first in automatic
// save's dialog, with its own text. Off, Vibe64 runs the project's quick check in the workspace before saving (the
// owner, 9 Dec 2026): the switch's line and its dialog say so, never that only each item's own tests run.
const QUICK_CHECK = "Off, Vibe64 runs only the project's quick check, in the workspace before saving: jskit check in a JSKIT project, " +
  "a few seconds. Without a quick check, the plan is Done straight away.";
// 9 Dec 2026: Chat settings' switches were compact, a 40px row under Material 3's 48px touch target. Comfortable keeps the
// switch as drawn and gives each a 48px row its label toggles.
// A source guard: this file reads the component's state with its render replaced, and a density is a Vuetify class that
// only a browser measures (the 48px row), so the declared attribute is the narrowest thing a unit test can hold.
it("draws Chat settings' three switches comfortable, a 48px row, never compact", () => {
  const source = readFileSync(new URL("../../src/components/studio/vibe64-session/Vibe64ChatModeControls.vue", import.meta.url), "utf8");
  const switches = source.match(/<v-switch[^>]*>/gu);
  expect(switches).toHaveLength(3);
  for (const control of switches) expect(control).toMatch(/ density="comfortable"/u);
});
it("Run full test suite after plan is on by default and turning it off asks first in the same dialog; Cancel keeps it on", async () => {
  const state = mount(undefined, false, routing({ mode: "senior" }));
  expect(FULL_TEST_SUITE_SETTING).toBe("Run full test suite after plan");
  expect(state.fullTestSuiteText.help).toBe("After a plan's Review and Deslop, Vibe64 runs the project's full test suite once, " +
    `before the plan is Done. ${QUICK_CHECK}`);
  // Source guard (the render is replaced here): the template shows that same help line, in a paragraph of its own.
  expect(readFileSync(new URL("../../src/components/studio/vibe64-session/Vibe64ChatModeControls.vue", import.meta.url), "utf8"))
    .toMatch(/<p class="text-body-small">\{\{ fullTestSuiteText\.help \}\}<\/p>/u);
  expect(state.fullTestSuite).toBe(true);
  expect(state.shownFullTestSuite).toBe(true);
  state.changeSetting("fullTestSuite", false);
  expect(state.offConfirm).toBe("fullTestSuite");
  expect(state.shownFullTestSuite).toBe(false);
  expect(state.shownAutoSave).toBe(true);
  expect(state.offConfirmText).toEqual({
    offTitle: "Turn off the full test suite after plans?", offAction: "Turn off the full test suite",
    what: "Once a plan's Review and Deslop completes it, Vibe64 runs the project's full test suite once before the plan is Done.",
    lost: "Without it, a plan is Done and saved without the full suite proving it.",
    after: QUICK_CHECK,
    help: state.fullTestSuiteText.help
  });
  expect(JSON.stringify(state.fullTestSuiteText)).not.toMatch(/own tests/u);
  expect(mocks.save).not.toHaveBeenCalled();
  state.offConfirm = "";
  expect(state.fullTestSuite).toBe(true);
  expect(state.shownFullTestSuite).toBe(true);
  expect(mocks.save).not.toHaveBeenCalled();
  state.changeSetting("fullTestSuite", false);
  await state.confirmOff();
  expect(state.offConfirm).toBe("");
  expect(mocks.save).toHaveBeenLastCalledWith({ mode: "senior", autoSave: true, workInParallel: true, fullTestSuite: false });
  expect(state.fullTestSuite).toBe(false);
  expect(state.autoSave).toBe(true);
  mocks.save.mockClear();
  await state.changeSetting("fullTestSuite", true);
  expect(state.offConfirm).toBe("");
  expect(mocks.save).toHaveBeenCalledOnce();
  expect(mocks.save).toHaveBeenLastCalledWith({ mode: "senior", autoSave: true, workInParallel: true, fullTestSuite: true });
  mocks.save.mockRejectedValueOnce(new Error("Connection interrupted."));
  state.changeSetting("fullTestSuite", false);
  await state.confirmOff();
  expect(state.fullTestSuite, "a failed save puts the switch back").toBe(true);
  expect(state.saveError).toBe("Connection interrupted.");
  const saved = mount(undefined, false, routing({ mode: "senior", fullTestSuite: false }));
  expect(saved.fullTestSuite).toBe(false);
});

it("Run full test suite after plan follows the other switches: hidden for temporary chats, lessons and Fix it; disabled for a non-owner", async () => {
  const temporary = mount(mocks.save, true);
  expect(temporary.finishingShown).toBe(false);
  await temporary.save("senior", { fullTestSuite: false });
  expect(mocks.save).toHaveBeenLastCalledWith({ mode: "senior" });
  app.unmount();
  const lesson = routing({ mode: "junior" });
  expect(mount(undefined, false, { session: { ...lesson.session, purpose: "learning" } }).finishingShown).toBe(false);
  app.unmount();
  const fix = mount(mocks.save, true, { requiredMode: "fix", session: {
    sessionId: "repair", metadata: { assistant_routing: JSON.stringify({ mode: "fix" }) } } });
  expect(fix.finishingShown).toBe(false);
  app.unmount();
  const approval = { available: false, approvalRequired: true, message: "Main chat runs on the owner's AI." };
  const purposes = Object.fromEntries(["custom", "senior", "junior", "auto", "review"].map((id) => [id, approval]));
  const member = mount(mocks.save, false, { purposes, ...routing({ mode: "auto" }) });
  expect(member.finishingShown).toBe(true);
  expect(member.switchesAvailable).toBe(false);
});

it("Chat settings hold Automatically save changes and Work in parallel; the passes after a plan are left to Passes", () => {
  const state = mount(undefined, false, routing({ mode: "junior" }));
  expect(AUTO_SAVE_SETTING).toBe("Automatically save changes");
  expect(Object.keys(state)).not.toContain("switches");
  expect(state.updatedPreferences).toEqual({ mode: "junior", autoSave: true, workInParallel: true, fullTestSuite: true });
});

// Work in parallel (6 Dec 2026): on unless the chat turns it off, saved with the chat's other settings, from its next
// request; a temporary chat saves none, as with automatic save.
it("Work in parallel is on by default, sits under automatic save, and turning it off saves it for the chat's next request", async () => {
  const state = mount(undefined, false, routing({ mode: "senior" }));
  expect(WORK_IN_PARALLEL_SETTING).toBe("Work in parallel");
  expect(state.workInParallel).toBe(true);
  await state.save("senior", { workInParallel: false });
  expect(mocks.save).toHaveBeenLastCalledWith({ mode: "senior", autoSave: true, workInParallel: false, fullTestSuite: true });
  expect(state.workInParallel).toBe(false);
  mocks.save.mockRejectedValueOnce(new Error("Connection interrupted."));
  await state.save("senior", { workInParallel: true });
  expect(state.workInParallel, "a failed save puts the switch back").toBe(false);
  const saved = mount(undefined, false, routing({ mode: "senior", workInParallel: false }));
  expect(saved.workInParallel).toBe(false);
  const temporary = mount(mocks.save, true);
  await temporary.save("senior");
  expect(mocks.save).toHaveBeenLastCalledWith({ mode: "senior" });
});
it("starts with save on when the chat has no saved preferences", () => {
  const state = mount(undefined, false, { session: { sessionId: "session-1", metadata: {} } });
  expect(state.autoSave).toBe(true);
});

it("a Custom chat keeps its save choice when it moves to Auto", async () => {
  const state = mount(undefined, false, routing({ mode: "custom", autoSave: false, override }));
  expect(state.switchesAvailable).toBe(true);
  expect(state.autoSave).toBe(false);
  await state.save("auto");
  expect(mocks.save).toHaveBeenLastCalledWith({ mode: "auto", autoSave: false, workInParallel: true, fullTestSuite: true });
  await state.save("auto", { autoSave: true });
  expect(mocks.save).toHaveBeenLastCalledWith({ mode: "auto", autoSave: true, workInParallel: true, fullTestSuite: true });
  expect(state.triggerLabel).toMatch(/Automatic save on$/);
});

it("the trigger names automatic save while it is on, and a failed save puts the switch back", async () => {
  const state = mount(undefined, false, routing({ mode: "auto", autoSave: false }));
  expect(state.triggerLabel).not.toMatch(/Automatic save/u);
  await state.save("auto", { autoSave: true });
  expect(state.triggerLabel).toMatch(/Automatic save on$/);
  mocks.save.mockRejectedValueOnce(new Error("Connection interrupted."));
  await state.save("auto", { autoSave: false });
  expect(state.autoSave).toBe(true);
});

it("a temporary chat never saves a finishing choice", async () => {
  const state = mount(mocks.save, true);
  await state.save("senior", { autoSave: true });
  expect(state.autoSave).toBe(false);
  expect(mocks.save).toHaveBeenLastCalledWith({ mode: "senior" });
});

it("a lesson shows no Chat settings, even with save saved on", () => {
  const lesson = routing({ mode: "junior" });
  const state = mount(undefined, false, { session: { ...lesson.session, purpose: "learning" } });
  expect(state.finishingShown).toBe(false);
  expect(state.switchesAvailable).toBe(false);
  expect(state.triggerLabel).not.toMatch(/Automatic/u);
});

it("ends each sentence of the mode label with one period", () => {
  const state = mount(undefined, false, { canConfigure: true, ...routing({ mode: "auto" }) });
  expect(state.triggerLabel).toBe("Chat mode: Auto. Senior for plans and reviews; Junior otherwise · Router: " +
    "Choose a model in Models. Automatic save on");
});

it("does not save Helper as a chat mode", async () => {
  const state = mount();
  await state.save("helper");
  expect(mocks.save).not.toHaveBeenCalled();
  expect(state.mode).toBe("junior");
});

it("keeps a merge repair on Fix it with AI while exposing the custom model picker", async () => {
  const openPicker = vi.fn();
  const state = mount(mocks.save, true, { requiredMode: "fix", onCustom: openPicker, session: {
    sessionId: "repair", metadata: { assistant_routing: JSON.stringify({ mode: "fix", autoSave: false }) }
  } });
  expect(state.modeLabel).toBe("Fix it with AI");
  expect(state.modes.map(({ id }) => id)).toEqual(["custom", "fix"]);
  expect(state.switchesAvailable).toBe(false);
  await state.save("junior");
  await state.save("senior");
  expect(mocks.save).not.toHaveBeenCalled();
  state.detailsOpen = true;
  state.openCustom();
  expect(state.detailsOpen).toBe(false);
  expect(openPicker).toHaveBeenCalledOnce();
  expect(state.mode).toBe("fix");
});

it("lists only Fix it with AI and Custom when Senior and Junior need the owner's approval", () => {
  const approval = { available: false, approvalRequired: true, message: "Main chat runs on the owner's AI." };
  const state = mount(mocks.save, true, { purposes: { senior: approval, junior: approval, fix: { available: true } } });
  expect(state.modes.map(({ id }) => id)).toEqual(["custom", "fix"]);
});

it("a team member's Main chat offers no mode, Custom model or Chat settings change", () => {
  const approval = { available: false, approvalRequired: true, message: "Main chat runs on the owner's AI." };
  const purposes = Object.fromEntries(["custom", "senior", "junior", "auto", "review"].map((id) => [id, approval]));
  const openPicker = vi.fn();
  const state = mount(mocks.save, false, { purposes, onCustom: openPicker, ...routing({ mode: "auto" }) });
  expect(state.ownerOnly).toBe(true);
  expect(state.modes).toEqual([]);
  expect(state.switchesAvailable).toBe(false);
  state.openCustom();
  expect(openPicker).not.toHaveBeenCalled();
  app.unmount();
  const temporary = mount(mocks.save, true, { purposes });
  expect(temporary.ownerOnly).toBe(false);
});

it("a failed save restores the mode and exact override", async () => {
  const state = mount();
  mocks.save.mockRejectedValueOnce(new Error("Previous assistant could not stop."));
  await state.save("senior", { autoSave: false });
  expect(state.mode).toBe("junior");
  expect(state.saveError).toBe("Previous assistant could not stop.");
  expect(state.updatedPreferences).toEqual({ mode: "junior", autoSave: true, workInParallel: true, fullTestSuite: true, override });
});

for (const temporary of [false, true]) {
  for (const phase of [{ active: true }, { connecting: true }, { active: true, connecting: true }]) {
    it(`saves ${temporary ? "temporary" : "main"} next-turn settings during ${JSON.stringify(phase)}`, async () => {
      const openPicker = vi.fn();
      const state = mount(temporary ? mocks.save : undefined, temporary, { ...phase, onCustom: openPicker });
      state.detailsOpen = true;
      state.openCustom();
      expect(openPicker).toHaveBeenCalledOnce();
      expect(state.detailsOpen).toBe(false);
      await state.save("senior");
      expect(mocks.save).toHaveBeenLastCalledWith(temporary ? { mode: "senior" } : { mode: "senior", autoSave: true, workInParallel: true, fullTestSuite: true });
    });
  }
}

for (const status of ["paused", "active"]) {
  it(`saves settings without cancelling a ${status} goal`, async () => {
    const goal = { status, objective: "Finish the agreed work", tokenBudget: 20000 };
    const openPicker = vi.fn();
    const state = mount(undefined, false, { goal, active: true, onCustom: openPicker });
    expect(state.hasGoal).toBe(true);
    expect(state.switchesAvailable).toBe(false);
    state.openCustom();
    expect(openPicker).toHaveBeenCalledOnce();
    await state.save("senior");
    expect(mocks.save).toHaveBeenLastCalledWith({ mode: "senior", autoSave: true, workInParallel: true, fullTestSuite: true });
    await state.save("auto");
    expect(mocks.save).toHaveBeenLastCalledWith({ mode: "auto", autoSave: true, workInParallel: true, fullTestSuite: true });
    expect(goal).toEqual({ status, objective: "Finish the agreed work", tokenBudget: 20000 });
  });
}

it("uses the shared native goal rather than stale session and routing snapshots", async () => {
  const state = mount(undefined, false, { goal: { status: "paused", objective: "Native goal" },
    session: { sessionId: "session-1", agentSession: { goal: { status: "active" }, turn: { goalStatus: "active" } },
      metadata: { assistant_routing: JSON.stringify({ mode: "senior", autoSave: true }),
        assistant_routing_goal: JSON.stringify({ status: "active" }) } } });
  expect(state.hasGoal).toBe(true);
  await state.save("junior");
  expect(mocks.save).toHaveBeenLastCalledWith({ mode: "junior", autoSave: true, workInParallel: true, fullTestSuite: true });
  app._instance.props.goal = null;
  await nextTick();
  expect(state.hasGoal).toBe(false);
});

it("the Models dialog hands its team key and other-tool steps to AI setup", () => {
  const state = mount();
  state.routingOpen = true;
  state.openAccountConnections({ providerId: "ai", section: "team" });
  expect(state.routingOpen).toBe(false);
  state.openAccountConnections({ providerId: "deepseek" });
  expect(mocks.openAccounts.mock.calls).toEqual([[{ providerId: "ai", section: "team" }], [{ providerId: "deepseek" }]]);
});
