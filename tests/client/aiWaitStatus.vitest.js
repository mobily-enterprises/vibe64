import { createRenderer, createSSRApp, effectScope, h, nextTick, reactive, ref, ssrContextKey, watch } from "vue";
import { renderToString } from "@vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, expect, it, vi } from "vitest";
import { createMaterialVuetifyOptions } from "@jskit-ai/material-web/client";
import { theme as vibe64Theme } from "../../src/theme/index.js";

const mocks = vi.hoisted(() => ({ sessions: null, auth: null, terminal: null }));
vi.mock("../../packages/vibe64-accounts/src/client/composables/useAccountAuthSessions.js", async () => {
  const { computed, reactive: makeReactive, ref: makeRef } = await import("vue");
  // The last sign-in sessions handed out, so a test can answer and read its calls.
  return { useAccountAuthSessions: () => (mocks.auth = {
    activeSessionFor: (id) => mocks.sessions[id] || null,
    authBusy: computed(() => Object.values(mocks.sessions).some((session) => session.status === "authenticating")),
    authCopyStatus: makeReactive({}), authSessionNeedsTerminalAttention: () => false, cancelSession: vi.fn(),
    copyAuthCode: vi.fn(), errorMessage: makeRef(""), localError: makeRef(""), loginDisabled: () => false,
    logoutAccount: vi.fn(), logoutAccountId: makeRef(""), openAuthUrl: vi.fn(), refreshStatus: vi.fn(),
    startApiKeyAuth: vi.fn(), startBrowserAuth: vi.fn(), startDeviceAuth: vi.fn(), stopPolling: vi.fn()
  }) };
});
vi.mock("/src/composables/useVibe64Terminal.js", async () => {
  const { ref: makeRef } = await import("vue");
  // The last terminal handed out, so a test can answer and read what is sent to it.
  return { useVibe64Terminal: () => (mocks.terminal = { terminalStatus: makeRef(""), terminalStarting: makeRef(false), terminalOutput: makeRef(""),
    terminalError: makeRef(""), attachTerminal: vi.fn(), applyTerminalSession: vi.fn(), hideTerminal: vi.fn(),
    disposeTerminalDisplay: vi.fn(), disposeTerminalUi: vi.fn(), sendTerminalData: vi.fn(async () => true) }) };
});
import AiWaitStatus from "../../packages/vibe64-accounts/src/client/studio/AiWaitStatus.vue";
import { useProviderAccountsSetup } from "../../packages/vibe64-accounts/src/client/composables/useProviderAccountsSetup.js";
import BackgroundTasksPanel from "../../src/components/studio/vibe64-session/Vibe64BackgroundTasksPanel.vue";
import { readFileSync } from "node:fs";
import { ALL_FINISHED, ANNOUNCE_CLEAR_MS, ANNOUNCE_GAP_MS, STOP_UNCONFIRMED, STOP_UNCONFIRMED_MS, backgroundItemClock,
  backgroundItemSpokenTime, backgroundItemsOnWorkingLine, backgroundTaskCount, useVibe64BackgroundItems }
  from "../../src/composables/useVibe64BackgroundItems.js";
import { backgroundTasksLabel } from "../../src/lib/vibe64BackgroundWorkLabel.js";

let app;
afterEach(() => {
  app?.unmount();
  app = null;
  vi.useRealTimers();
});

function mount(component, props) {
  const node = () => ({});
  const renderer = createRenderer({ createComment: node, createElement: node, createText: node, setText() {}, setElementText() {},
    patchProp() {}, insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp(component.render ? { ...component, render: () => null } : component, props);
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return app._instance.setupState;
}

it("shows a spinner and what is happening only while active", async () => {
  const render = (props) => {
    const view = createSSRApp(AiWaitStatus, props);
    view.use(createVuetify({ ssr: true }));
    return renderToString(view);
  };
  expect(await render({ active: false, label: "Starting Claude's sign-in." })).not.toContain("ai-wait");
  const html = await render({ active: true, label: "Starting Claude's sign-in." });
  expect(html).toContain('role="status"');
  expect(html).toContain("v-progress-circular");
  expect(html).toContain("Starting Claude&#39;s sign-in.");
  expect(html).not.toContain("Still working");
});

it("says it is still working once a wait passes its threshold, and starts over for the next wait", async () => {
  vi.useFakeTimers();
  const props = reactive({ active: true, label: "Checking", slowAfterMs: 1000 });
  const child = ref(null);
  mount({ setup: () => () => h(AiWaitStatus, { ...props, ref: child }) });
  const state = { get slow() { return child.value.$.setupState.slow; } };
  vi.advanceTimersByTime(999);
  expect(state.slow).toBe(false);
  vi.advanceTimersByTime(1);
  expect(state.slow).toBe(true);
  props.active = false;
  await nextTick();
  expect(state.slow).toBe(false);
  props.active = true;
  await nextTick();
  vi.advanceTimersByTime(500);
  expect(state.slow).toBe(false);
});

it("names each sign-in phase and spins only while Vibe64 or the provider is working", async () => {
  const session = (id, extra) => ({ id: `auth-${id}`, account: { id, label: id }, status: "authenticating", ...extra });
  mocks.sessions = reactive({});
  const setup = effectScope().run(() => useProviderAccountsSetup({
    accounts: { isLoading: ref(false), saveGitIdentityCommand: {} }, actionsEnabled: true, statusLoaded: true,
    accountRows: [{ id: "claude", label: "Claude Code", connected: false }, { id: "codex", label: "Codex", connected: false }]
  }));
  const phase = (value) => [setup.sessionWaiting(value), setup.sessionStatusMessage(value)];

  expect(phase(session("claude", {}))).toEqual([true, "Starting Claude's sign-in. This can take up to a minute."]);
  const ready = session("claude", { authUrl: "https://claude.com/cai/oauth/authorize" });
  expect(phase(ready)).toEqual([false, "Sign in in the browser, then return here to finish connecting."]);
  mocks.sessions.claude = ready;
  setup.claudeCode.value = "fixture-code";
  await setup.submitClaudeCode(ready);
  expect(phase(ready)).toEqual([true, "Checking your code with Claude. This can take up to a minute."]);
  expect(setup.sessionWaiting({ ...ready, status: "failed" })).toBe(false);

  expect(phase(session("codex", { mode: "device" }))[0]).toBe(true);
  expect(phase(session("codex", { mode: "device", userCode: "ABCD-1234" })))
    .toEqual([false, "Enter the code in ChatGPT. This screen continues by itself once you approve it."]);
  expect(phase(session("codex", { mode: "api_key" }))[0]).toBe(true);
  // A pending sign-in keeps its button's name under the spinner; the line says what is happening.
  const claudeAccount = { id: "claude", label: "Claude Code", authLabel: "Sign in with Claude" };
  expect([setup.primaryAuthPending(claudeAccount), setup.primaryAuthLabel(claudeAccount), setup.primaryAuthWaitLabel(claudeAccount)])
    .toEqual([true, "Sign in with Claude", "Sign-in in progress…"]);
});

// A sign-in setup over Claude and Codex rows, neither connected.
function signInSetup() {
  mocks.sessions = reactive({});
  return effectScope().run(() => useProviderAccountsSetup({
    accounts: { isLoading: ref(false), saveGitIdentityCommand: {} }, actionsEnabled: true, statusLoaded: true,
    accountRows: [{ id: "claude", label: "Claude Code", connected: false }, { id: "codex", label: "Codex", connected: false }]
  }));
}

it("tries a failed sign-in again only once it was cancelled", async () => {
  const setup = signInSetup();
  const claude = { id: "claude", label: "Claude Code", connected: false };
  const failed = { id: "auth-claude", account: claude, status: "failed" };
  mocks.auth.cancelSession.mockResolvedValueOnce(false);
  await setup.retryAccountAuth(claude, failed);
  expect([mocks.auth.cancelSession.mock.calls, mocks.auth.startBrowserAuth.mock.calls.length]).toEqual([[[failed]], 0]);
  mocks.auth.cancelSession.mockResolvedValueOnce(true);
  await setup.retryAccountAuth(claude, failed);
  expect(mocks.auth.startBrowserAuth.mock.calls).toEqual([["claude", {}]]);
});

it("clears a typed API key once its sign-in ends, also when the provider refuses it", async () => {
  const setup = signInSetup();
  const codex = { id: "codex", label: "Codex", connected: false };
  setup.apiKeyInput(codex).value = "  fixture-key  ";
  mocks.auth.startApiKeyAuth.mockRejectedValueOnce(new Error("OpenAI refused the key."));
  await expect(setup.startAccountApiKeyAuth(codex)).rejects.toThrow("OpenAI refused the key.");
  expect([mocks.auth.startApiKeyAuth.mock.calls, setup.apiKeyInput(codex).value, setup.authStartBusy.value])
    .toEqual([[["codex", "fixture-key"]], "", false]);
});

// The code the person pastes back from Claude's sign-in page goes to the login terminal as keystrokes.
const CLAUDE_SESSION = { id: "auth-claude", account: { id: "claude", label: "Claude Code" }, status: "authenticating",
  authUrl: "https://claude.com/cai/oauth/authorize" };

it("sends a pasted Claude code to the login terminal and marks it as being checked", async () => {
  const setup = signInSetup();
  const terminal = mocks.terminal;
  setup.claudeCode.value = `  ${"a".repeat(4096)}  `;
  await setup.submitClaudeCode(CLAUDE_SESSION);
  expect(terminal.sendTerminalData.mock.calls).toEqual([[`${"a".repeat(4096)}\r`]]);
  expect([setup.claudeCode.value, setup.sessionWaiting(CLAUDE_SESSION), mocks.auth.localError.value]).toEqual(["", true, ""]);
});

it("refuses a pasted Claude code with whitespace, control characters or over 4096 characters, sending nothing", async () => {
  const setup = signInSetup();
  const terminal = mocks.terminal;
  for (const code of ["abc def", "abc\ndef", "abc\tdef", "abc\u0007def", "abc\u001b[31mdef", "a".repeat(4097)]) {
    mocks.auth.localError.value = "";
    setup.claudeCode.value = code;
    await setup.submitClaudeCode(CLAUDE_SESSION);
    expect(mocks.auth.localError.value, JSON.stringify(code)).toBe("Paste only the authorization code from Claude.");
    expect(setup.claudeCode.value, "the person's paste stays to be corrected").toBe(code);
  }
  expect(terminal.sendTerminalData).not.toHaveBeenCalled();
  expect(setup.sessionWaiting(CLAUDE_SESSION)).toBe(false);
});

it("says the connection was interrupted when a Claude code did not reach the login terminal, and the person can submit again", async () => {
  const setup = signInSetup();
  const terminal = mocks.terminal;
  // Opening the login terminal for the session the first time clears the field, so the code is typed again after it.
  setup.claudeCode.value = "fixture-code";
  terminal.sendTerminalData.mockResolvedValueOnce(false);
  await setup.submitClaudeCode(CLAUDE_SESSION);
  expect(mocks.auth.localError.value).toBe("The sign-in connection was interrupted. Try submitting the code again.");
  expect([setup.sessionWaiting(CLAUDE_SESSION), setup.claudeCodeChecking.value]).toEqual([false, false]);
  // With the terminal already open, a code that was not sent stays in the field.
  setup.claudeCode.value = "fixture-code";
  terminal.sendTerminalData.mockRejectedValueOnce(new Error("The terminal closed."));
  await setup.submitClaudeCode(CLAUDE_SESSION);
  expect([mocks.auth.localError.value, setup.claudeCode.value, setup.sessionWaiting(CLAUDE_SESSION), setup.claudeCodeChecking.value])
    .toEqual(["The terminal closed.", "fixture-code", false, false]);
  terminal.sendTerminalData.mockResolvedValueOnce(false);
  await setup.submitClaudeCode(CLAUDE_SESSION);
  expect([setup.claudeCode.value, setup.sessionWaiting(CLAUDE_SESSION)]).toEqual(["fixture-code", false]);
  await setup.submitClaudeCode(CLAUDE_SESSION);
  expect([mocks.auth.localError.value, setup.claudeCode.value, setup.sessionWaiting(CLAUDE_SESSION)]).toEqual(["", "", true]);
  expect(terminal.sendTerminalData.mock.calls.at(-1)).toEqual(["fixture-code\r"]);
});

it("ignores a Claude code for another account, a sign-in that is not waiting, an empty code and a second submit in flight", async () => {
  const setup = signInSetup();
  const terminal = mocks.terminal;
  setup.claudeCode.value = "fixture-code";
  await setup.submitClaudeCode({ ...CLAUDE_SESSION, account: { id: "codex" } });
  await setup.submitClaudeCode({ ...CLAUDE_SESSION, status: "failed" });
  await setup.submitClaudeCode(undefined);
  setup.claudeCode.value = "   ";
  await setup.submitClaudeCode(CLAUDE_SESSION);
  expect(terminal.sendTerminalData).not.toHaveBeenCalled();
  setup.claudeCode.value = "fixture-code";
  let answer;
  terminal.sendTerminalData.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
  const first = setup.submitClaudeCode(CLAUDE_SESSION);
  await vi.waitFor(() => expect(terminal.sendTerminalData).toHaveBeenCalledTimes(1));
  await setup.submitClaudeCode(CLAUDE_SESSION);
  expect(terminal.sendTerminalData).toHaveBeenCalledTimes(1);
  answer(true);
  await first;
  expect(setup.sessionWaiting(CLAUDE_SESSION)).toBe(true);
});

// Public #64: while the AI waits on background work, its background tasks panel lists each item it waits on, with what it
// is, how long it has run and its own Stop (useVibe64BackgroundItems, Vibe64BackgroundTasksPanel.vue); the icon that
// opens it is vibe64BackgroundTasksPanel.vitest.js's.
const NOW = new Date("2026-12-11T10:00:00.000Z");
const ago = (seconds) => new Date(NOW.getTime() - seconds * 1000).toISOString();
const command = (id, label, seconds = 65, extra = {}) => ({ id, kind: "local_bash", label, startedAt: ago(seconds), status: "running", ...extra });
const LONG_LABEL = `Run the whole browser suite against the staging copy so the new checkout flow is proved at every width ${"and again ".repeat(10)}`.trim();

function backgroundItems(turn, { stop = vi.fn(), active = true } = {}) {
  const state = reactive({ turn, active });
  const scope = effectScope();
  const items = scope.run(() => useVibe64BackgroundItems({
    active: () => state.active,
    items: () => state.turn.backgroundItems,
    count: () => state.turn.backgroundTasks,
    unknown: () => state.turn.backgroundItemsUnknown === true,
    stop
  }));
  scopes.push(scope);
  return { items, state, stop };
}
const scopes = [];
afterEach(() => { while (scopes.length) scopes.pop().stop(); });
// The live region's sentences are said one after another, each after ANNOUNCE_GAP_MS of it empty and held that long:
// let `sentences` of them be said.
async function said(sentences = 1) {
  await vi.advanceTimersByTimeAsync(2 * ANNOUNCE_GAP_MS * sentences);
}
/** Every value the live region takes, as it takes it. */
function heard(items) {
  const values = [];
  const scope = effectScope();
  scope.run(() => watch(() => items.announcement, (value) => values.push(value), { flush: "sync" }));
  scopes.push(scope);
  return values;
}

// The panel as the person sees it once they open it with the icon.
async function renderBackground(items) {
  if (items.visible && !items.open) items.toggleOpen();
  const view = createSSRApp(BackgroundTasksPanel, { state: items, id: "background-tasks", buttonId: "background-tasks-icon" });
  // The app's own Vuetify, so the kinds' icons are the app's.
  view.use(createVuetify({ ...createMaterialVuetifyOptions(vibe64Theme), ssr: true }));
  return renderToString(view);
}
const liveRegion = (html) => html.match(/<span[^>]*aria-live="polite"[^>]*>([\s\S]*?)<\/span>/u)?.[1] ?? null;
const stopButtons = (html) => [...html.matchAll(/<button[^>]*aria-label="(Stop[^"]*)"[^>]*>/gu)];
const listItems = (html) => html.match(/<li\b/gu)?.length ?? 0;

it("lists one background command with what it is, how long it has run and its own text Stop", async () => {
  vi.useFakeTimers({ now: NOW });
  const { items } = backgroundItems({ backgroundTasks: 1, backgroundItems: [command("bg-1", "Run the full test suite")] });
  expect(items.visible).toBe(true);
  expect(items.rows).toHaveLength(1);
  expect(items.rows[0]).toMatchObject({ id: "bg-1", icon: "$terminal", label: "Run the full test suite", clock: "1:05",
    stopName: "Stop Run the full test suite", busy: false, refusal: "" });
  const html = await renderBackground(items);
  // A region named by its heading, holding a list.
  const region = html.match(/<section[^>]*role="region"[^>]*>/u)?.[0] || "";
  expect(region).toBeTruthy();
  expect(region).toMatch(/aria-labelledby="[^"]+"/u);
  expect(html).toContain("<ul");
  expect(listItems(html)).toBe(1);
  // The label: body-large, as an M3 list item's headline is.
  expect(html).toMatch(/class="[^"]*text-body-large[^"]*"[^>]*>[\s\S]*Run the full test suite/u);
  // The time: label-small on on-surface-variant, tabular figures, hidden from screen readers so it is never read out.
  expect(html).toMatch(/<span[^>]*class="[^"]*text-label-small[^"]*text-on-surface-variant[^"]*vibe64-background-item__time[^"]*"[^>]*aria-hidden="true"[^>]*>1:05<\/span>/u);
  // A text button, never filled, named for what it stops.
  const [stop] = stopButtons(html);
  expect(stop[1]).toBe("Stop Run the full test suite");
  expect(stop[0]).toContain("v-btn--variant-text");
  expect(stop[0]).not.toContain("v-btn--variant-flat");
  expect(stop[0]).not.toContain("aria-describedby");
  // No expander for one item, and the live region starts empty.
  expect(html).not.toContain("aria-expanded");
  expect(liveRegion(html)).toBe("");
});

it("gives a helper agent its own icon, and every item a label even when the AI gave none", () => {
  vi.useFakeTimers({ now: NOW });
  const { items } = backgroundItems({ backgroundTasks: 3, backgroundItems: [
    { id: "a", kind: "local_agent", label: "Review the plan", startedAt: ago(3), status: "running" },
    { id: "b", kind: "command", label: "", startedAt: ago(3), status: "running" },
    { id: "c", kind: "agent", label: "  ", startedAt: ago(3), status: "running" }
  ] });
  expect(items.rows.map((row) => [row.icon, row.kindName, row.label])).toEqual([
    ["$smartToy", "Helper", "Review the plan"],
    ["$terminal", "Command", "background task"],
    ["$smartToy", "Helper", "background task"]
  ]);
  // One noun in every state: an unlabelled one is a background task, whatever its kind, told apart by its place.
  expect(items.rows.map((row) => row.stopName)).toEqual(["Stop Review the plan", "Stop background task 1 of 2", "Stop background task 2 of 2"]);
});

it("tells apart items that share a name by their place among them", async () => {
  vi.useFakeTimers({ now: NOW });
  const stop = vi.fn(async () => ({ ok: true, stopped: true }));
  const unlabelled = [
    { id: "a", kind: "command", label: "", startedAt: ago(3), status: "running" },
    command("b", "Lint"),
    { id: "c", kind: "local_bash", label: " ", startedAt: ago(3), status: "running" },
    { id: "d", kind: "command", startedAt: ago(3), status: "running" }
  ];
  const { items, state } = backgroundItems({ backgroundTasks: 4, backgroundItems: unlabelled }, { stop });
  expect(items.rows.map((row) => row.stopName)).toEqual(["Stop background task 1 of 3", "Stop Lint",
    "Stop background task 2 of 3", "Stop background task 3 of 3"]);
  // What is shown stays the label; the place is only in what is said.
  expect(items.rows[2].label).toBe("background task");
  await items.stopItem("c");
  state.turn = { backgroundTasks: 3, backgroundItems: unlabelled.filter((item) => item.id !== "c") };
  // "Stopping background task 2 of 3." as the stop is accepted, then this.
  await said(2);
  expect(items.announcement).toBe("Stopped background task 2 of 3.");
});

it("keeps a long label to one cut line, whole in the tooltip and in the accessible names", async () => {
  vi.useFakeTimers({ now: NOW });
  const { items } = backgroundItems({ backgroundTasks: 1, backgroundItems: [command("long", LONG_LABEL)] });
  expect(items.rows[0].label).toBe(LONG_LABEL);
  const html = await renderBackground(items);
  const label = html.match(/<p[^>]*class="[^"]*vibe64-background-item__label[^"]*"[^>]*>([\s\S]*?)<\/p>/u);
  expect(label[0]).toContain("text-truncate");
  // The tooltip repeats the label, so the label is not described by it as well.
  expect(label[0]).not.toContain("aria-describedby");
  expect(label[1]).toContain(LONG_LABEL);
  expect(stopButtons(html)[0][1]).toBe(`Stop ${LONG_LABEL}`);
});

it("keeps Stop's place while its stop is pending, and sends it only once", async () => {
  vi.useFakeTimers({ now: NOW });
  const stop = vi.fn(() => new Promise(() => {}));
  const { items } = backgroundItems({ backgroundTasks: 1, backgroundItems: [command("bg-1", "Run the full test suite")] }, { stop });
  void items.stopItem("bg-1");
  void items.stopItem("bg-1");
  expect(stop).toHaveBeenCalledTimes(1);
  expect(stop).toHaveBeenCalledWith("bg-1");
  expect(items.rows[0]).toMatchObject({ busy: true, stopName: "Stopping Run the full test suite" });
  const html = await renderBackground(items);
  const button = html.match(/<button[^>]*aria-label="Stopping Run the full test suite"[^>]*>([\s\S]*?)<\/button>/u);
  expect(button[0]).toContain("v-btn--variant-text");
  // Both words are laid out in one cell, so the button keeps one width; only the current one shows.
  expect(button[1]).toMatch(/vibe64-background-item__stop-word--hidden[^>]*>Stop</u);
  expect(button[1]).toMatch(/vibe64-background-item__stop-word"[^>]*>Stopping…</u);
  expect(button[0]).not.toMatch(/\sdisabled/u);
  // Unavailable while pending, yet still focusable: JSKIT's v-pending (aria-disabled, a second press ignored, focus kept,
  // as the plan line's Stop), never disabled, and no hand-made styling of its own.
  expect(stopButtons(html)[0][0]).not.toContain("v-btn--disabled");
  const item = readFileSync(new URL("../../src/components/studio/vibe64-session/Vibe64BackgroundItem.vue", import.meta.url), "utf8");
  expect(item).toContain('v-pending="row.busy"');
  expect(item).not.toContain("aria-disabled");
});

it("says a stop worked through the polite live region, and the item shows stopping until it goes", async () => {
  vi.useFakeTimers({ now: NOW });
  const stop = vi.fn(async () => ({ ok: true, stopped: true }));
  const { items, state } = backgroundItems({ backgroundTasks: 2,
    backgroundItems: [command("bg-1", "Run the full test suite"), command("bg-2", "Watch the build")] }, { stop });
  expect(await items.stopItem("bg-1")).toBe(true);
  await said();
  // Accepted is not yet stopped: it is said as stopping (its Stop's name says so too), and stopped once it has gone.
  expect(items.announcement).toBe("Stopping Run the full test suite.");
  expect(items.rows[0]).toMatchObject({ busy: true, stopName: "Stopping Run the full test suite", refusal: "" });
  let html = await renderBackground(items);
  expect(liveRegion(html)).toBe("Stopping Run the full test suite.");
  state.turn = { backgroundTasks: 1, backgroundItems: [command("bg-2", "Watch the build")] };
  await said();
  expect(items.announcement).toBe("Stopped Run the full test suite.");
  // A few seconds on, the region is emptied, so no old result waits there.
  await vi.advanceTimersByTimeAsync(ANNOUNCE_CLEAR_MS);
  expect(items.announcement).toBe("");
  // The last item ends on its own: the list goes, the panel closes itself, and that is always said.
  state.turn = { backgroundTasks: 0, backgroundItems: [] };
  await nextTick();
  expect(items.visible).toBe(false);
  await said();
  html = await renderBackground(items);
  // The panel has gone: no region of it is drawn.
  expect(html).not.toContain('role="region"');
  expect(stopButtons(html)).toHaveLength(0);
  expect(liveRegion(html)).toBe(ALL_FINISHED);
  expect(ALL_FINISHED).toBe("All background tasks finished.");
});

it("shows a refused stop under its item, in the error colour, says why, and lets Stop be pressed again", async () => {
  vi.useFakeTimers({ now: NOW });
  const refusals = [
    () => Promise.reject(new Error("That command already finished.")),
    async () => ({ ok: true, stopped: false, message: "Claude would not stop that helper." }),
    async () => ({ ok: false }),
  ];
  const expected = ["That command already finished.", "Claude would not stop that helper.", "It did not stop. Try Stop again."];
  for (const [index, refusal] of refusals.entries()) {
    const stop = vi.fn(refusal);
    const { items } = backgroundItems({ backgroundTasks: 1, backgroundItems: [command("bg-1", "Run the full test suite")] }, { stop });
    expect(await items.stopItem("bg-1")).toBe(false);
    await said();
    expect(items.rows[0]).toMatchObject({ busy: false, refusal: expected[index], stopName: "Stop Run the full test suite" });
    // Said with the item's name, so it is clear which one did not stop.
    expect(items.announcement).toBe(`Run the full test suite: ${expected[index]}`);
    const html = await renderBackground(items);
    // A compact row on the error container, its error icon and its text.
    const refusalText = html.match(/<p[^>]*id="([^"]+)"[^>]*class="[^"]*vibe64-background-item__refusal[^"]*"[^>]*>([\s\S]*?)<\/p>/u);
    expect(refusalText[2]).toContain("v-icon");
    expect(refusalText[2]).toMatch(new RegExp(`<span[^>]*>${expected[index].replace(/[.]/gu, "\\.")}</span>`, "u"));
    const button = stopButtons(html)[0][0];
    expect(button).toContain(`aria-describedby="${refusalText[1]}"`);
    expect(liveRegion(html)).toBe(`Run the full test suite: ${expected[index]}`);
    // Pressed again, the stop is sent again, and the last refusal stays until a stop works.
    const retry = Promise.withResolvers();
    stop.mockImplementation(() => retry.promise);
    const again = items.stopItem("bg-1");
    expect(items.rows[0]).toMatchObject({ busy: true, refusal: expected[index] });
    expect(stop).toHaveBeenCalledTimes(2);
    retry.resolve({ ok: true, stopped: true });
    expect(await again).toBe(true);
    expect(items.rows[0].refusal).toBe("");
  }
});

it("announces the same result again when it happens again, cleared first each time", async () => {
  vi.useFakeTimers({ now: NOW });
  const stop = vi.fn(() => Promise.reject(new Error("Nothing is running.")));
  const { items } = backgroundItems({ backgroundTasks: 1, backgroundItems: [command("bg-1", "Lint")] }, { stop });
  const values = heard(items);
  await items.stopItem("bg-1");
  // The region was empty: the sentence comes once it has been empty for the gap.
  expect(values).toEqual([]);
  await vi.advanceTimersByTimeAsync(ANNOUNCE_GAP_MS);
  expect(values).toEqual(["Lint: Nothing is running."]);
  await items.stopItem("bg-1");
  // Held for the gap, then emptied, and said again only after another gap of real time.
  await vi.advanceTimersByTimeAsync(ANNOUNCE_GAP_MS);
  expect(values).toEqual(["Lint: Nothing is running.", ""]);
  await vi.advanceTimersByTimeAsync(ANNOUNCE_GAP_MS - 1);
  expect(values).toEqual(["Lint: Nothing is running.", ""]);
  await vi.advanceTimersByTimeAsync(1);
  expect(values).toEqual(["Lint: Nothing is running.", "", "Lint: Nothing is running."]);
});

it("says each of two refused stops in turn, each with its item's name", async () => {
  vi.useFakeTimers({ now: NOW });
  const stop = vi.fn(() => Promise.reject(new Error("Nothing is running.")));
  const { items } = backgroundItems({ backgroundTasks: 2, backgroundItems: [command("a", "Build"), command("b", "Lint")] }, { stop });
  const values = heard(items);
  await Promise.all([items.stopItem("a"), items.stopItem("b")]);
  await said(2);
  expect(values).toEqual(["Build: Nothing is running.", "", "Lint: Nothing is running."]);
});

it("says each of two stops that never took effect in turn, each with its item's name", async () => {
  vi.useFakeTimers({ now: NOW });
  const stop = vi.fn(async () => ({ ok: true, stopped: true }));
  const { items } = backgroundItems({ backgroundTasks: 2, backgroundItems: [command("a", "Build"), command("b", "Lint")] }, { stop });
  await items.stopItem("a");
  await items.stopItem("b");
  await said(2);
  const values = heard(items);
  await vi.advanceTimersByTimeAsync(STOP_UNCONFIRMED_MS);
  await said(2);
  // "Stopping Lint.", said as it was accepted, is emptied a few seconds on; then each in turn.
  expect(values).toEqual(["", `Build: ${STOP_UNCONFIRMED}`, "", `Lint: ${STOP_UNCONFIRMED}`]);
  expect(items.rows.map((row) => row.refusal)).toEqual([STOP_UNCONFIRMED, STOP_UNCONFIRMED]);
});

it("shows an item the server is stopping as Stopping…, with nothing to press", async () => {
  vi.useFakeTimers({ now: NOW });
  const { items, stop } = backgroundItems({ backgroundTasks: 1,
    backgroundItems: [command("bg-1", "Run the full test suite", 65, { status: "stopping" })] });
  expect(items.rows[0]).toMatchObject({ busy: true, stopName: "Stopping Run the full test suite" });
  expect(await items.stopItem("bg-1")).toBe(false);
  expect(stop).not.toHaveBeenCalled();
  const html = await renderBackground(items);
  expect(html).toMatch(/<li[^>]*data-state="stopping"/u);
  expect(html).toContain("Stopping…");
});

it("says the AI doesn't list its background tasks, for an engine that can't, with its count where it gives one", async () => {
  vi.useFakeTimers({ now: NOW });
  const { items, state } = backgroundItems({ backgroundTasks: 2, backgroundItems: null, backgroundItemsUnknown: true });
  expect(items.visible).toBe(true);
  expect(items.unknown).toBe(true);
  expect(items.unknownText).toBe("This AI doesn't list its background tasks.");
  expect([items.count, items.heading, items.buttonLabel]).toEqual([2, "Background tasks · 2", "Background tasks, 2 running"]);
  const html = await renderBackground(items);
  expect(html).toMatch(/<section[^>]*role="region"/u);
  // An info icon and body-medium text.
  const sentence = html.match(/<p[^>]*class="([^"]*vibe64-background-tasks-panel__unknown[^"]*)"[^>]*>([\s\S]*?)<\/p>/u);
  expect(sentence[1]).toContain("text-body-medium");
  expect(sentence[1]).toContain("text-on-surface-variant");
  expect(sentence[2]).toContain("v-icon");
  expect(sentence[2]).toContain("This AI doesn&#39;t list its background tasks.");
  // No count from the engine: none shown.
  state.turn = { backgroundTasks: 0, backgroundItems: null, backgroundItemsUnknown: true };
  await nextTick();
  expect([items.count, items.heading, items.buttonLabel]).toEqual([null, "Background tasks", "Background tasks"]);
  // The panel as drawn for that state: the same sentence, a heading with no count, and nothing to stop or list.
  const after = await renderBackground(items);
  expect(after).toContain("This AI doesn&#39;t list its background tasks.");
  expect(after).toMatch(/<h2[^>]*>Background tasks<\/h2>/u);
  expect(after).not.toContain("· 2");
  expect(stopButtons(after)).toHaveLength(0);
  expect(listItems(after)).toBe(0);
});

it("shows nothing, and ticks nothing, while the working line says something else", async () => {
  vi.useFakeTimers({ now: NOW });
  const { items, state } = backgroundItems({ backgroundTasks: 1, backgroundItems: [command("bg-1", "Build")] }, { active: false });
  expect(items.visible).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  expect(await renderBackground(items)).not.toContain("Background tasks");
  state.active = true;
  await nextTick();
  expect(await renderBackground(items)).toContain("Background tasks");
  expect(vi.getTimerCount()).toBe(1);
});

it("lists a turn's background items whenever the working line speaks for the turn, not only in Claude's background phase", () => {
  // Codex runs its background commands while its turn works and never enters a background phase (public #64).
  const line = (fields) => backgroundItemsOnWorkingLine({ active: true, observationLost: false, reconnecting: false, phase: "", ...fields });
  expect(line({})).toBe(true);
  expect(line({ phase: "background" })).toBe(true);
  expect(line({ phase: "compacting" })).toBe(false);
  expect(line({ observationLost: true })).toBe(false);
  expect(line({ reconnecting: true })).toBe(false);
  expect(line({ active: false })).toBe(false);
});

it("ticks every item's time each second from one interval, only while there are items, and stops it when unmounted", async () => {
  vi.useFakeTimers({ now: NOW });
  const { items, state } = backgroundItems({ backgroundTasks: 2,
    backgroundItems: [command("a", "Build", 5), command("b", "Test", 3599)] });
  expect(items.rows.map((row) => row.clock)).toEqual(["0:05", "59:59"]);
  expect(vi.getTimerCount()).toBe(1);
  vi.advanceTimersByTime(1000);
  expect(items.rows.map((row) => row.clock)).toEqual(["0:06", "1:00:00"]);
  // The spoken time is coarse and never in a live region.
  expect(items.rows[1].spokenElapsed).toBe("running for 1 hour");
  const html = await renderBackground(items);
  expect(liveRegion(html)).not.toContain("0:06");
  state.turn = { backgroundTasks: 0, backgroundItems: [] };
  await nextTick();
  // What is said as they end is emptied a few seconds later; then nothing runs.
  await said();
  await vi.advanceTimersByTimeAsync(ANNOUNCE_CLEAR_MS);
  expect(vi.getTimerCount()).toBe(0);
  state.turn = { backgroundTasks: 1, backgroundItems: [command("c", "Lint", 1)] };
  await nextTick();
  expect(vi.getTimerCount()).toBe(1);
  scopes.pop().stop();
  expect(vi.getTimerCount()).toBe(0);
  const unknown = backgroundItems({ backgroundTasks: 2, backgroundItems: null, backgroundItemsUnknown: true });
  expect(unknown.items.visible).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("reads a duration as a clock that never jumps width within its unit", () => {
  expect([-5_000, 0, 9_999, 65_000, 3_599_000, 3_723_000, 36_000_000].map(backgroundItemClock))
    .toEqual(["0:00", "0:00", "0:09", "1:05", "59:59", "1:02:03", "10:00:00"]);
});

it("says how long an item has run in words a screen reader reads", () => {
  expect([0, 1_000, 41_000, 60_000, 125_000, 3_600_000, 3_900_000, 7_260_000].map(backgroundItemSpokenTime))
    .toEqual(["0 seconds", "1 second", "41 seconds", "1 minute", "2 minutes", "1 hour", "1 hour 5 minutes", "2 hours 1 minute"]);
});

it("brings Stop back with why when an accepted stop never takes effect", async () => {
  vi.useFakeTimers({ now: NOW });
  const stop = vi.fn(async () => ({ ok: true, stopped: true }));
  const { items, state } = backgroundItems({ backgroundTasks: 2,
    backgroundItems: [command("a", "Build"), command("b", "Lint")] }, { stop });
  expect(await items.stopItem("a")).toBe(true);
  expect(await items.stopItem("b")).toBe(true);
  // The server says it is stopping "b": that one is left alone.
  state.turn = { backgroundTasks: 2, backgroundItems: [command("a", "Build"), command("b", "Lint", 65, { status: "stopping" })] };
  await nextTick();
  await vi.advanceTimersByTimeAsync(STOP_UNCONFIRMED_MS - 1);
  expect(items.rows[0]).toMatchObject({ busy: true, refusal: "" });
  await vi.advanceTimersByTimeAsync(1);
  await said();
  expect(items.rows[0]).toMatchObject({ busy: false, state: "running", refusal: STOP_UNCONFIRMED, stopName: "Stop Build" });
  expect(items.announcement).toBe(`Build: ${STOP_UNCONFIRMED}`);
  expect(STOP_UNCONFIRMED).toBe("The AI didn't stop it. Try again or stop the whole turn.");
  expect(items.rows[1]).toMatchObject({ busy: true, state: "stopping" });
  // An item that goes in time clears its timer.
  stop.mockClear();
  expect(await items.stopItem("a")).toBe(true);
  state.turn = { backgroundTasks: 0, backgroundItems: [] };
  await said(3);
  expect(items.announcement).toBe(`Stopped Build. Stopped Lint. ${ALL_FINISHED}`);
  await vi.advanceTimersByTimeAsync(ANNOUNCE_CLEAR_MS);
  expect(items.announcement).toBe("");
  expect(vi.getTimerCount()).toBe(0);
});

it("says tasks that finish on their own, in one sentence, and all of them as the last one goes", async () => {
  vi.useFakeTimers({ now: NOW });
  const seven = ["npm run build", "npm run lint", "npm test", "tail -f log", "npm run e2e", "npm run watch", "npm run dev"]
    .map((label, index) => command(`t-${index}`, label));
  const { items, state } = backgroundItems({ backgroundTasks: 7, backgroundItems: seven });
  const values = heard(items);
  state.turn = { backgroundTasks: 6, backgroundItems: seven.slice(0, 6) };
  await said();
  state.turn = { backgroundTasks: 4, backgroundItems: seven.slice(2, 6) };
  await said();
  state.turn = { backgroundTasks: 1, backgroundItems: seven.slice(5, 6) };
  await said();
  expect(values.filter(Boolean)).toEqual(["npm run dev finished.", "npm run build and npm run lint finished.",
    "3 background tasks finished."]);
  state.turn = { backgroundTasks: 0, backgroundItems: [] };
  await said();
  expect(items.announcement).toBe(ALL_FINISHED);
});

it("says nothing for the tasks a turn that has ended takes with it", async () => {
  vi.useFakeTimers({ now: NOW });
  const { items, state } = backgroundItems({ backgroundTasks: 1, backgroundItems: [command("a", "npm run build")] });
  state.active = false;
  state.turn = { backgroundTasks: 0, backgroundItems: [] };
  await said();
  expect(items.announcement).toBe("");
});

it("counts background tasks one way for the working line, the icon and the panel", () => {
  const listed = (count) => Array.from({ length: count }, (_, index) => command(`t-${index}`, `Task ${index}`));
  expect(backgroundTaskCount({ backgroundTasks: 3, backgroundItems: listed(2) })).toBe(3);
  expect(backgroundTaskCount({ backgroundTasks: 1, backgroundItems: listed(2) })).toBe(2);
  // An emptied list runs none, in the same update, whatever count the engine still says.
  expect(backgroundTaskCount({ backgroundTasks: 1, backgroundItems: [] })).toBe(0);
  // An engine that can't list them runs its own count.
  expect(backgroundTaskCount({ backgroundTasks: 2, backgroundItems: null })).toBe(2);
  expect(backgroundTaskCount({})).toBe(0);
  expect([0, 1, 2].map(backgroundTasksLabel)).toEqual(["Still working · waiting on background tasks…",
    "Still working · waiting on 1 background task…", "Still working · waiting on 2 background tasks…"]);
});
