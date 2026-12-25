import fs from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The lent browser's screens, mounted live with real Vue: the Lend my browser switch (with the fresh sign-in a host may
// ask for and the code to paste when the extension does not answer), the session's banner everyone sees, and Your
// browser in the settings. Whether this person may lend, and the loan lengths offered, are the server's answers
// (canLend, durations). The loan's own answers are browserLoan.unit.test.js's; its routes' policies are
// browserLoanRoutes.unit.test.js's.

const harness = vi.hoisted(() => ({ answers: {}, events: [], reports: [], requests: [], storeUrl: "" }));
vi.mock("@jskit-ai/http-web/client/lib/httpClient", () => ({
  getHttpWebClient: () => ({
    async request(url, options = {}) {
      const key = `${options.method || "GET"} ${url.split("?")[0]}`;
      harness.requests.push({ key, body: options.body });
      if (!Object.hasOwn(harness.answers, key)) throw new Error(`Unexpected request: ${key}`);
      const answer = harness.answers[key];
      return typeof answer === "function" ? answer(options.body) : answer;
    }
  })
}));
// Each useRealtimeEvent the composables register, so a test can fire one.
vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({
  useRealtimeEvent: (options) => { harness.events.push(options); }
}));
vi.mock("@jskit-ai/shell-web/client/directives/vPending", () => ({ vPending: {} }));
// The shell's action feedback (its snackbar): each report a screen makes.
vi.mock("@jskit-ai/shell-web/client/error", () => ({
  useShellWebErrorRuntime: () => ({ report: (feedback) => { harness.reports.push(feedback); } })
}));
vi.mock("../../packages/vibe64-browser-loan/src/client/clockTime.js", () => ({ clockTime: (value) => (value ? "14:31" : "") }));
vi.mock("../../packages/vibe64-browser-loan/src/shared/browserExtension.js", async (original) => ({
  ...await original(),
  get BROWSER_EXTENSION_STORE_URL() { return harness.storeUrl; }
}));

import BannerComponent from "../../packages/vibe64-browser-loan/src/client/BrowserLoanBanner.vue";
import SettingsComponent from "../../packages/vibe64-browser-loan/src/client/BrowserExtensionSettings.vue";
import SwitchComponent from "../../packages/vibe64-browser-loan/src/client/BrowserLoanSwitch.vue";
import { useBrowserLoan } from "../../packages/vibe64-browser-loan/src/client/useBrowserLoan.js";

/**
 * The component with its template compiled to resolve Vuetify's components by name, so each stays its tag (v-btn,
 * v-dialog) with the props Vue gives it, and only its default slot renders.
 */
function byTag(component) {
  const { descriptor } = parse(fs.readFileSync(component.__file, "utf8"), { filename: component.__file });
  const { code } = compile(descriptor.template.content, {
    bindingMetadata: compileScript(descriptor, { id: component.__file }).bindings,
    mode: "function",
    prefixIdentifiers: true
  });
  return { ...component, render: new Function("Vue", code)(Vue) };
}

const Banner = byTag(BannerComponent);
const Settings = byTag(SettingsComponent);
const LendSwitch = byTag(SwitchComponent);

const cleanups = [];
beforeEach(() => {
  harness.answers = {};
  harness.events = [];
  harness.reports = [];
  harness.requests = [];
  harness.storeUrl = "";
});
afterEach(() => {
  while (cleanups.length) cleanups.pop()();
  delete globalThis.chrome;
  vi.useRealTimers();
});

/**
 * A component mounted live in a plain node tree, so a test reads what it shows and presses its buttons without a DOM.
 * A node's parent isn't enumerable, so a failed assertion that holds nodes never diffs the whole tree through it.
 */
function mount(component, props = {}) {
  const node = (tag, text = "") => Object.defineProperty({ children: [], props: {}, tag, text }, "parent", { value: null, writable: true });
  const renderer = Vue.createRenderer({
    createComment: () => node("#comment"),
    createElement: (tag) => node(tag),
    createText: (text) => node("#text", text),
    insert(child, parent, anchor = null) {
      child.parent = parent;
      const at = anchor ? parent.children.indexOf(anchor) : -1;
      parent.children.splice(at < 0 ? parent.children.length : at, 0, child);
    },
    nextSibling: (target) => target.parent?.children[target.parent.children.indexOf(target) + 1] || null,
    parentNode: (target) => target.parent,
    patchProp(target, key, _previous, next) { target.props[key] = next; },
    remove(target) { target.parent?.children.splice(target.parent.children.indexOf(target), 1); },
    setElementText(target, text) { target.children = [node("#text", text)]; },
    setText(target, text) { target.text = text; }
  });
  const root = node("#root");
  const app = renderer.createApp(component, props);
  app.config.warnHandler = () => {};
  // Vitest compiles components for the server, whose setup records each one in the render's context.
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.mount(root);
  cleanups.push(() => app.unmount());
  const textOf = (target) => target.text + target.children.map(textOf).join("");
  const clean = (text) => text.replace(/\s+/gu, " ").trim();
  const tagged = (target, tag) => [...(target.tag === tag ? [target] : []), ...target.children.flatMap((child) => tagged(child, tag))];
  return {
    all: (tag) => tagged(root, tag),
    // A button by its text or its aria-label.
    button: (label) => tagged(root, "v-btn").find((button) => clean(textOf(button)) === label || button.props["aria-label"] === label),
    field: (label) => tagged(root, "v-text-field").find((field) => field.props.label === label),
    text: (target = root) => clean(textOf(target))
  };
}

// Fake timers fake only the functions named, so each test that fakes a timer fakes its clear too: the real one cannot
// clear a fake timer. Neither fakes setImmediate, which settle waits on.
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function until(check) {
  for (let turn = 0; turn < 50 && !check(); turn += 1) await settle();
  expect(check(), "it never happened").toBe(true);
}

/** The composable for session s1 of acme, against `answers`, kept until the test ends. */
async function sessionLoan(answers, sessionId = "s1") {
  Object.assign(harness.answers, answers);
  const scope = Vue.effectScope();
  const loan = scope.run(() => useBrowserLoan({ projectSlug: "acme", sessionId }));
  cleanups.push(() => scope.stop());
  await settle();
  return loan;
}

const SIGN_IN_URL = "https://sign-in.example/account/open/acme";
const SOCKET_URL = "ws://127.0.0.1:4000/api/vibe64/browser-loan/socket";
const LOAN = Object.freeze({ active: true, lentByName: "Kim", endsAt: "2026-12-03T14:30:00Z", connected: false, lastCommand: null });
const IDLE_LENDER = Object.freeze({ active: false, canLend: true, durations: [15, 30, 60], elsewhere: null, lastEnd: null });
const LOCAL_LENDER = Object.freeze({ ...IDLE_LENDER, durations: [15, 30, 60, "until-stopped"] });
const PAIRING = Object.freeze({ loan: LOAN, pairingCode: "one-time-code", socketUrl: SOCKET_URL, extensionIds: ["dpimmodjlbmplcjnlbmkkkhakchfnmna"] });
const STATUS_PATH = "GET /api/vibe64/projects/acme/browser-loan";
const LEND_PATH = "POST /api/vibe64/projects/acme/browser-loan";
const STOP_PATH = "POST /api/vibe64/projects/acme/browser-loan/stop";

/** What useBrowserLoan gives the switch and the banner, with the status set by the test. */
function browserLoan({ status, stops = [] }) {
  const state = Vue.ref(status);
  const dialogOpen = Vue.ref(false);
  return {
    status: state,
    loan: Vue.computed(() => (state.value?.active === true ? state.value : null)),
    canLend: Vue.computed(() => state.value?.canLend === true),
    endsAt: Vue.computed(() => (state.value?.endsAt ? "14:30" : "")),
    busy: Vue.ref(""),
    loading: Vue.ref(false),
    loadError: Vue.ref(""),
    actionError: Vue.ref(""),
    confirmation: Vue.ref(null),
    pairing: Vue.ref(null),
    dialogOpen,
    setDialogOpen: (value) => { dialogOpen.value = value; },
    pasteCode: () => {},
    clearError: () => {},
    load: async () => {},
    lend: async () => {},
    stop: async () => { stops.push("stop"); }
  };
}

/** A page's chrome.runtime with the Vibe64 extension installed: it keeps each pair message's callback for the test to answer. */
function installedExtension() {
  const asked = [];
  globalThis.chrome = { runtime: { lastError: undefined, sendMessage: (id, message, reply) => { asked.push({ id, message, reply }); } } };
  return asked;
}

const shown = (view, label) => view.field(label)?.props["model-value"] ?? view.field(label)?.props.modelValue;

it("the switch is the lender's, and only while their browser is not lent here", async () => {
  const member = mount(LendSwitch, { browserLoan: browserLoan({ status: { ...LOAN, active: false, canLend: false } }) });
  const lender = browserLoan({ status: IDLE_LENDER });
  const lenderView = mount(LendSwitch, { browserLoan: lender });
  expect(member.button("Lend my browser")).toBeUndefined();
  expect(member.all("v-dialog"), "someone who can't lend gets no dialog either").toHaveLength(0);
  lenderView.button("Lend my browser").props.onClick();
  await Vue.nextTick();
  expect(lenderView.text()).toMatch(/The AI can open and use tabs in a Vibe64 tab group in your browser, signed in as you\. It asks you before each new site, unless you turned that off\./u);
  for (const label of ["15 min", "30 min", "60 min"]) expect(lenderView.button(label), label).toBeTruthy();
  expect(lenderView.button("Until I stop it"), "offered only where the server's durations include it").toBeUndefined();
  expect(lenderView.button("Lend for 30 minutes")).toBeTruthy();
  expect(lenderView.text()).not.toMatch(/vibe64\.dev|Management/u);

  lender.status.value = { ...LOAN, canLend: true };
  await Vue.nextTick();
  expect(lenderView.button("Lend my browser"), "the banner's Stop replaces the switch while it is lent").toBeUndefined();
});

it("Until I stop it is offered where the server's durations include it, and lends with no end", async () => {
  let lent = false;
  const loan = await sessionLoan({
    [STATUS_PATH]: () => (lent ? { ...LOAN, endsAt: null, canLend: true, durations: LOCAL_LENDER.durations } : LOCAL_LENDER),
    [LEND_PATH]: () => { lent = true; return { ...PAIRING, loan: { ...LOAN, endsAt: null } }; }
  });
  const view = mount(LendSwitch, { browserLoan: loan });
  const banner = mount(Banner, { browserLoan: loan });
  view.button("Lend my browser").props.onClick();
  await Vue.nextTick();
  const choices = view.all("v-btn-toggle")[0];
  expect(choices.props.modelValue, "30 minutes stays the first choice").toBe(30);
  expect(view.button("Until I stop it").props.value).toBe("until-stopped");
  choices.props["onUpdate:modelValue"]("until-stopped");
  await Vue.nextTick();
  await view.button("Lend until I stop it").props.onClick();
  await settle();
  await Vue.nextTick();
  expect(harness.requests.find((request) => request.key === LEND_PATH).body).toEqual({ sessionId: "s1", minutes: "until-stopped" });
  expect(banner.text()).toMatch(/Using Kim's browser until you stop it/u);
});

it("the Lend dialog's end sentence fits the length chosen: no time to be up for a loan until it is stopped", async () => {
  const view = mount(LendSwitch, { browserLoan: browserLoan({ status: LOCAL_LENDER }) });
  view.button("Lend my browser").props.onClick();
  await Vue.nextTick();
  expect(view.text()).toContain("The loan ends when its time is up, when you press Stop, when you close the tab group or the browser, or when the editor restarts.");
  view.all("v-btn-toggle")[0].props["onUpdate:modelValue"]("until-stopped");
  await Vue.nextTick();
  expect(view.text()).toContain("The loan ends when you press Stop, when you close the tab group or the browser, or when the editor restarts.");
  expect(view.text()).not.toMatch(/time is up/u);
});

it("with no lengths from the server, Lend is offered disabled, with no length in its label", async () => {
  const view = mount(LendSwitch, { browserLoan: browserLoan({ status: { ...IDLE_LENDER, durations: [] } }) });
  view.button("Lend my browser").props.onClick();
  await Vue.nextTick();
  const lend = view.all("v-btn").find((button) => Object.hasOwn(button.props, "data-vibe64-browser-lend"));
  expect(lend.props.disabled).toBe(true);
  expect(view.text(lend)).toBe("Lend");
});

it("Lend refused for an old sign-in shows the switch's sign-in prompt, and the code to paste when no extension answers", async () => {
  let fresh = false;
  const loan = await sessionLoan({
    [STATUS_PATH]: () => (fresh ? { ...LOAN, canLend: true, durations: [15, 30, 60] } : IDLE_LENDER),
    [LEND_PATH]: () => (fresh
      ? PAIRING
      : { ok: false, code: "vibe64_browser_confirmation_required",
        error: "Confirm it's you first: lending your browser needs a sign-in less than 5 minutes old.",
        details: { signInUrl: SIGN_IN_URL } })
  });
  // A page in a browser with no extension that talks to it has no chrome.runtime.
  expect(globalThis.chrome).toBeUndefined();
  const view = mount(LendSwitch, { browserLoan: loan });
  view.button("Lend my browser").props.onClick();
  await Vue.nextTick();

  await loan.lend(30);
  await Vue.nextTick();
  expect(view.text()).toMatch(/Confirm it's you first: lending your browser needs a sign-in less than 5 minutes old\./u);
  expect(view.button("Confirm it's you").props.href).toBe(SIGN_IN_URL);
  expect(loan.actionError.value, "the refusal is the prompt, not an error line").toBe("");

  fresh = true;
  await loan.lend(30);
  await Vue.nextTick();
  expect(view.text()).not.toMatch(/Confirm it's you first/u);
  expect(view.text()).toMatch(/The Vibe64 extension didn't answer this page\. Open the extension's popup in the browser you are lending, and paste these two there\./u);
  expect(shown(view, "Pairing code")).toBe("one-time-code");
  expect(shown(view, "Editor address")).toBe(SOCKET_URL);
});

it("the banner says whose browser until when, waiting or connected, and the newest command; Stop is the lender's alone", async () => {
  const stops = [];
  const lenderView = mount(Banner, { browserLoan: browserLoan({ status: { ...LOAN, canLend: true }, stops }) });
  const member = browserLoan({ status: { ...LOAN } });
  const memberView = mount(Banner, { browserLoan: member });

  for (const view of [lenderView, memberView]) {
    expect(view.text()).toMatch(/Using Kim's browser until 14:30/u);
    expect(view.text()).toMatch(/Waiting for the extension/u);
    expect(view.text()).toMatch(/No command yet\./u);
  }
  expect(memberView.all("v-btn"), "someone who can't lend cannot stop it").toHaveLength(0);
  lenderView.button("Stop").props.onClick();
  expect(stops).toEqual(["stop"]);

  member.status.value = { ...LOAN, connected: true, lastCommand: { op: "cdp", method: "Page.navigate", at: "2026-12-03T14:01:00Z" } };
  await Vue.nextTick();
  expect(memberView.text()).toMatch(/Connected/u);
  expect(memberView.text()).not.toMatch(/Waiting for the extension/u);
  expect(memberView.text()).toMatch(/Newest command: cdp Page\.navigate at 14:31\./u);

  // A loan without an end: only someone who can stop it is told it lasts until they do.
  member.status.value = { ...LOAN, endsAt: null };
  await Vue.nextTick();
  expect(memberView.text()).toMatch(/Using Kim's browser until Kim stops it/u);
  expect(memberView.text()).not.toMatch(/until you stop it/u);
  const lender = browserLoan({ status: { ...LOAN, endsAt: null, canLend: true } });
  expect(mount(Banner, { browserLoan: lender }).text()).toMatch(/Using Kim's browser until you stop it/u);

  member.status.value = { active: false };
  await Vue.nextTick();
  expect(memberView.all("v-alert").map((alert) => alert.props["aria-label"]), "the banner clears when the loan ends").toEqual([undefined]);
  expect(memberView.text(memberView.all("v-alert")[0])).toBe("The browser loan has ended.");
});

it("Lend waits for the extension, which then asks in the browser; the dialog closes once the extension is connected", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const asked = installedExtension();
  let lent = false;
  const loan = await sessionLoan({
    [STATUS_PATH]: () => (lent ? { ...LOAN, canLend: true } : IDLE_LENDER),
    [LEND_PATH]: () => { lent = true; return PAIRING; }
  });
  const view = mount(LendSwitch, { browserLoan: loan });
  view.button("Lend my browser").props.onClick();
  await Vue.nextTick();

  const lending = loan.lend(30);
  await until(() => asked.length === 1);
  expect(asked[0].message).toEqual({ type: "pair", socketUrl: SOCKET_URL, code: "one-time-code" });
  // The extension's answer can take a while: the page still waits after 10 s.
  vi.advanceTimersByTime(10_000);
  await settle();
  expect(view.text()).toMatch(/Handing the loan to your Vibe64 extension/u);
  asked[0].reply({ ok: true, pending: true });
  await lending;
  await Vue.nextTick();
  expect(view.text()).toMatch(/Check your browser: the Vibe64 extension asks you to allow this pairing there\./u);
  expect(view.field("Pairing code"), "no code to paste while the extension is asking").toBeUndefined();
  expect(view.all("v-dialog")[0].props.modelValue).toBe(true);

  loan.status.value = { ...LOAN, canLend: true, connected: true };
  await Vue.nextTick();
  expect(view.all("v-dialog")[0].props.modelValue, "connected: the banner says the rest").toBe(false);
});

it("the extension's refusals of a pairing read as sentences, beside the code to paste", async () => {
  const asked = installedExtension();
  let lent = false;
  const loan = await sessionLoan({
    [STATUS_PATH]: () => (lent ? { ...LOAN, canLend: true } : IDLE_LENDER),
    [LEND_PATH]: () => { lent = true; return PAIRING; }
  });
  const view = mount(LendSwitch, { browserLoan: loan });
  view.button("Lend my browser").props.onClick();
  await Vue.nextTick();
  const sentences = {
    "already-lent": "This browser is already lent to another session. Stop that loan first, then lend it here.",
    declined: "You declined the pairing in your browser.",
    "refused-host": "The Vibe64 extension pairs only with an editor's own page, at that editor's own address."
  };
  for (const [code, sentence] of Object.entries(sentences)) {
    const lending = loan.lend(30);
    await until(() => asked.length > 0);
    asked.shift().reply({ ok: false, error: code });
    await lending;
    await Vue.nextTick();
    expect(view.text(), code).toContain(sentence);
    expect(view.text()).not.toContain(`said: ${code}`);
    expect(shown(view, "Pairing code")).toBe("one-time-code");
    loan.pairing.value = null;
    await Vue.nextTick();
  }
});

it("the code stays reachable: asking offers it and Stop, and while the loan waits the lender's banner offers Pair by pasting", async () => {
  const asked = installedExtension();
  let lent = false;
  const loan = await sessionLoan({
    [STATUS_PATH]: () => (lent ? { ...LOAN, canLend: true } : IDLE_LENDER),
    [LEND_PATH]: () => { lent = true; return PAIRING; },
    [STOP_PATH]: () => { lent = false; return { ok: true }; }
  });
  const switchView = mount(LendSwitch, { browserLoan: loan });
  const bannerView = mount(Banner, { browserLoan: loan });
  const dialog = () => switchView.all("v-dialog")[0].props;
  switchView.button("Lend my browser").props.onClick();
  await Vue.nextTick();
  const lending = loan.lend(30);
  await until(() => asked.length === 1);
  asked[0].reply({ ok: true, pending: true });
  await lending;
  await Vue.nextTick();

  // Asking in the browser: the code to paste and Stop are there too.
  expect(switchView.text()).toMatch(/Check your browser/u);
  expect(switchView.button("Stop"), "the asking dialog can stop the loan").toBeTruthy();
  switchView.button("Pair by pasting").props.onClick();
  await Vue.nextTick();
  expect(shown(switchView, "Pairing code")).toBe("one-time-code");
  expect(shown(switchView, "Editor address")).toBe(SOCKET_URL);
  expect(switchView.text(), "the extension did answer: the code is the person's choice").not.toMatch(/didn't answer this page/u);
  expect(dialog().persistent, "a click outside never loses the code").toBe(true);
  switchView.button("Done").props.onClick();
  await Vue.nextTick();
  expect(dialog().modelValue).toBe(false);

  // Lent and not connected, with the code in this browser: the lender's banner opens it again.
  expect(bannerView.text()).toMatch(/Waiting for the extension/u);
  bannerView.button("Pair by pasting").props.onClick();
  await Vue.nextTick();
  expect(dialog().modelValue).toBe(true);
  expect(shown(switchView, "Pairing code")).toBe("one-time-code");

  // Stop from the dialog ends the loan and closes it.
  await switchView.button("Stop").props.onClick();
  await settle();
  await Vue.nextTick();
  expect(harness.requests.some((request) => request.key === STOP_PATH)).toBe(true);
  expect(dialog().modelValue).toBe(false);
  expect(bannerView.button("Pair by pasting")).toBeUndefined();
});

it("the banner offers Pair by pasting only to the lender, while the loan waits, in the browser that has the code", async () => {
  const pairing = { code: "one-time-code", socketUrl: SOCKET_URL, extensionIds: [], pairing: false, paired: false, pending: true, error: "" };
  const lender = browserLoan({ status: { ...LOAN, canLend: true } });
  lender.pairing.value = pairing;
  const lenderElsewhere = browserLoan({ status: { ...LOAN, canLend: true } });
  const member = browserLoan({ status: { ...LOAN } });
  member.pairing.value = pairing;
  const views = [lender, lenderElsewhere, member].map((props) => mount(Banner, { browserLoan: props }));
  expect(views[0].button("Pair by pasting")).toBeTruthy();
  expect(views[1].button("Pair by pasting"), "another browser of the lender's has no code to show").toBeUndefined();
  expect(views[2].button("Pair by pasting")).toBeUndefined();
  lender.status.value = { ...LOAN, canLend: true, connected: true };
  await Vue.nextTick();
  expect(views[0].button("Pair by pasting"), "connected: nothing to pair").toBeUndefined();
});

it("a session no longer shown stops the banner's reads: no error, no loading and no retry", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let failing = true;
  let held = null;
  const sessionId = Vue.ref("s1");
  const loan = await sessionLoan({
    [STATUS_PATH]: () => {
      if (held) return held;
      return failing ? { ok: false, error: "The editor did not answer." } : { ...LOAN };
    }
  }, sessionId);
  expect(loan.loadError.value).toBe("The editor did not answer.");

  sessionId.value = "";
  await settle();
  expect(loan.loadError.value, "no session, nothing unchecked").toBe("");
  expect(loan.loading.value).toBe(false);
  const reads = () => harness.requests.filter((request) => request.key === STATUS_PATH).length;
  const before = reads();
  vi.advanceTimersByTime(90_000);
  await settle();
  expect(reads(), "the retry stopped with the session").toBe(before);

  // A read still out when the session goes: loading ends, and its late answer is dropped.
  failing = false;
  let answer;
  held = new Promise((resolve) => { answer = resolve; });
  sessionId.value = "s2";
  await settle();
  expect(loan.loading.value).toBe(true);
  sessionId.value = "";
  await settle();
  expect(loan.loading.value).toBe(false);
  answer({ ...LOAN });
  await settle();
  expect(loan.status.value).toBeNull();
  expect(loan.loading.value).toBe(false);
});

/** Every node of a mounted view with these tags. */
const nodes = (view, ...tags) => tags.flatMap((tag) => view.all(tag));

it("the banner announces only whether the extension is connected and when the loan ends, never each command", async () => {
  const member = browserLoan({ status: { ...LOAN } });
  const view = mount(Banner, { browserLoan: member });
  const live = () => nodes(view, "div", "span", "p").filter((node) => ["status", "alert"].includes(node.props.role) || node.props["aria-live"] === "polite");
  const [alert] = view.all("v-alert");
  expect(["status", "alert"], `the banner itself is no live region (role ${alert.props.role})`).not.toContain(alert.props.role);
  expect(live()).toHaveLength(1);
  expect(view.text(live()[0])).toMatch(/Waiting for the extension/u);
  expect(view.text(live()[0])).not.toMatch(/command/u);
  const newest = nodes(view, "span").find((node) => Object.hasOwn(node.props, "data-vibe64-browser-newest"));
  expect(newest.props["aria-live"]).toBe("off");
  const [chip] = view.all("v-chip");
  expect(chip.props.size, "its words are readable").not.toBe("x-small");
  expect(String(chip.props.class)).toMatch(/text-label-large/u);

  member.status.value = { ...LOAN, connected: true, lastCommand: { op: "eval", at: "2026-12-03T14:01:00Z" } };
  await Vue.nextTick();
  expect(view.text(live()[0])).toMatch(/Connected/u);
  expect(view.text(live()[0])).not.toMatch(/eval/u);
  member.status.value = { active: false };
  await Vue.nextTick();
  const alerts = view.all("v-alert");
  expect(alerts, "only the visible ended line is left of the banner").toHaveLength(1);
  expect(Object.hasOwn(alerts[0].props, "data-vibe64-browser-ended"), "only the visible ended line is left of the banner").toBe(true);
  expect(live(), "the live region outlives the banner, to say it ended").toHaveLength(1);
  expect(view.text(live()[0])).toMatch(/ended/u);
});

it("a banner whose read failed offers Try again, and reads again every 30 seconds until it can", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  let failing = true;
  const loan = await sessionLoan({
    [STATUS_PATH]: () => (failing ? { ok: false, error: "The editor did not answer." } : { ...LOAN })
  });
  const view = mount(Banner, { browserLoan: loan });
  await Vue.nextTick();
  expect(view.text()).toMatch(/couldn't check whether a browser is lent to this session: The editor did not answer\./u);
  const reads = () => harness.requests.filter((request) => request.key === STATUS_PATH).length;
  expect(reads()).toBe(1);
  await view.button("Try again").props.onClick();
  expect(reads()).toBe(2);

  vi.advanceTimersByTime(30_000);
  await settle();
  expect(reads(), "read again after 30 seconds").toBe(3);
  failing = false;
  vi.advanceTimersByTime(30_000);
  await settle();
  await Vue.nextTick();
  expect(reads()).toBe(4);
  expect(view.text()).toMatch(/Using Kim's browser until/u);
  vi.advanceTimersByTime(90_000);
  await settle();
  expect(reads(), "no more reads once one succeeds").toBe(4);
});

it("a banner that could not check says so politely: a status, not an alert", () => {
  const member = browserLoan({ status: null });
  member.loadError.value = "The editor did not answer.";
  const view = mount(Banner, { browserLoan: member });
  const [alert] = view.all("v-alert");
  expect(Object.hasOwn(alert.props, "data-vibe64-browser-unchecked")).toBe(true);
  expect(alert.props.role, "Vuetify's alert would interrupt a screen reader with role=\"alert\"").toBe("status");
});

it("a Stop the banner could not do goes to the shell's snackbar, never a line that moves the session below", async () => {
  const lender = browserLoan({ status: { ...LOAN, canLend: true } });
  lender.stop = async () => { lender.actionError.value = "The editor did not answer."; };
  const view = mount(Banner, { browserLoan: lender });
  await view.button("Stop").props.onClick();
  await Vue.nextTick();
  expect(harness.reports).toEqual([{ source: "vibe64.browser-loan.stop", intent: "action-feedback", severity: "error",
    channel: "snackbar", message: "The editor did not answer." }]);
  expect(view.text()).not.toContain("The editor did not answer.");
});

const LISTS = Object.freeze({ allow: [], block: ["bank.example"], askBeforeNewSites: true, canLend: true });

/** Your browser, against `answers`; its requests and realtime listeners are its own. */
async function yourBrowser({ storeUrl = "", answers = {}, canLend = true } = {}) {
  harness.storeUrl = storeUrl;
  harness.requests = [];
  harness.events = [];
  harness.answers = {
    "GET /api/vibe64/browser-loan/site-lists": { ...LISTS, canLend },
    "GET /api/vibe64/browser-loan": { active: false },
    ...answers
  };
  const { requests, events } = harness;
  const view = mount(Settings);
  await settle();
  await Vue.nextTick();
  return { view, requests, events };
}

const textareas = (view) => view.all("v-textarea");
const errorsOf = (field) => field.props["error-messages"] ?? field.props.errorMessages;

it("Your browser keeps its place with a skeleton while the settings are read, not a bar", async () => {
  const { view } = await yourBrowser({ answers: { "GET /api/vibe64/browser-loan/site-lists": () => new Promise(() => {}) } });
  const [skeleton] = view.all("v-skeleton-loader");
  expect(skeleton.props["aria-label"]).toBe("Reading your browser settings");
  expect(view.all("v-progress-linear")).toHaveLength(0);
  expect(textareas(view)).toHaveLength(0);
});

it("Your browser offers the download with its four steps until the store listing exists, then the store's link", async () => {
  const { view: download } = await yourBrowser();
  expect(download.button("Download the extension").props.href).toBe("/api/vibe64/browser-extension.zip");
  for (const step of [/Unzip the download/u, /Open chrome:\/\/extensions/u, /Turn on Developer mode/u, /Press Load unpacked and pick the folder/u]) {
    expect(download.text()).toMatch(step);
  }
  expect(download.button("Add to Chrome")).toBeUndefined();
  expect(download.text()).toMatch(/Your browser is not lent to any session\./u);

  const { view: store } = await yourBrowser({ storeUrl: "https://chromewebstore.google.com/detail/vibe64/abc" });
  expect(store.button("Add to Chrome").props.href).toBe("https://chromewebstore.google.com/detail/vibe64/abc");
  expect(store.button("Download the extension")).toBeUndefined();
  expect(store.text()).not.toMatch(/Developer mode/u);

  const { view: member } = await yourBrowser({ canLend: false });
  expect(member.text()).toMatch(/This account can't lend its browser to a session here\./u);
  expect(textareas(member)).toHaveLength(0);
  expect(member.button("Download the extension")).toBeUndefined();
});

it("a refused site shows under its own list, and the saved lists read back as the server kept them", async () => {
  let refuse = true;
  const { view, requests } = await yourBrowser({ answers: {
    "PUT /api/vibe64/browser-loan/site-lists": (body) => (refuse
      ? { ok: false, code: "vibe64_browser_site_invalid", error: "\"https://x.example\" in the block list is not a site.",
        details: { list: "block", entry: "https://x.example" } }
      : { ...LISTS, allow: body.allow, block: body.block })
  } });
  const [allow, block] = textareas(view);
  expect(block.props.modelValue).toBe("bank.example");
  block.props["onUpdate:modelValue"]("bank.example\nhttps://x.example");
  await Vue.nextTick();
  await view.button("Save").props.onClick();
  await Vue.nextTick();
  expect(errorsOf(textareas(view)[1])).toEqual(["\"https://x.example\" in the block list is not a site."]);
  expect(errorsOf(allow), "the allow list has no error").toEqual([]);
  expect(requests.at(-1).body).toEqual({ allow: [], block: ["bank.example", "https://x.example"], askBeforeNewSites: true });

  refuse = false;
  textareas(view)[1].props["onUpdate:modelValue"]("bank.example, other.example");
  await Vue.nextTick();
  await view.button("Save").props.onClick();
  await Vue.nextTick();
  expect(errorsOf(textareas(view)[1])).toEqual([]);
  expect(view.text()).toMatch(/Saved\./u);
});

it("asking before each new site is a switch, on by default, saved with the lists and kept as an edit", async () => {
  let failing = false;
  let kept = { ...LISTS };
  const { view, requests, events } = await yourBrowser({ answers: {
    "GET /api/vibe64/browser-loan/site-lists": () => (failing ? { ok: false, error: "The site lists could not be read." } : kept),
    "PUT /api/vibe64/browser-loan/site-lists": (body) => { kept = { ...LISTS, ...body }; return kept; }
  } });
  const asking = () => view.all("v-switch")[0];
  expect(asking().props.label).toBe("Ask me before the AI opens a new site");
  expect(asking().props.modelValue).toBe(true);
  expect(textareas(view)[0].props.hint).toBe("Empty: any site, each asked for first.");

  asking().props["onUpdate:modelValue"](false);
  await Vue.nextTick();
  expect(textareas(view)[0].props.hint).toBe("Empty: any site.");
  // A read again on reconnect, good or failed, leaves the unsaved choice alone.
  const connect = events.find((listener) => listener.event === "connect");
  for (const fails of [true, false]) {
    failing = fails;
    connect.onEvent();
    await settle();
    await Vue.nextTick();
    expect(asking().props.modelValue).toBe(false);
  }
  await view.button("Save").props.onClick();
  await Vue.nextTick();
  expect(requests.at(-1)).toEqual({ key: "PUT /api/vibe64/browser-loan/site-lists",
    body: { allow: [], block: ["bank.example"], askBeforeNewSites: false } });
  expect(asking().props.modelValue).toBe(false);
});

it("Your browser shows the site lists only once they are read: a failed read offers Try again and no Save", async () => {
  let failing = true;
  const { view, requests } = await yourBrowser({ answers: {
    "GET /api/vibe64/browser-loan/site-lists": () => (failing ? { ok: false, error: "The site lists could not be read." } : LISTS)
  } });
  expect(view.text()).toMatch(/The site lists could not be read\./u);
  expect(textareas(view), "no empty lists to save over the person's").toHaveLength(0);
  expect(view.all("v-switch")).toHaveLength(0);
  expect(view.button("Save")).toBeUndefined();
  expect(requests.some((request) => request.key.startsWith("PUT"))).toBe(false);

  failing = false;
  await view.button("Try again").props.onClick();
  await Vue.nextTick();
  expect(view.text()).not.toMatch(/could not be read/u);
  expect(textareas(view)[1].props.modelValue).toBe("bank.example");
  expect(view.button("Save")).toBeTruthy();
});

it("Your browser reads the loan only for the lender, and reads again when the realtime connection comes back", async () => {
  const member = await yourBrowser({ canLend: false });
  expect(member.requests.map((request) => request.key), "only the read that says who may lend")
    .toEqual(["GET /api/vibe64/browser-loan/site-lists"]);
  for (const listener of member.events) expect(Vue.unref(listener.enabled), listener.event).toBe(false);

  const lender = await yourBrowser();
  const before = lender.requests.length;
  expect(lender.requests.map((request) => request.key).sort())
    .toEqual(["GET /api/vibe64/browser-loan", "GET /api/vibe64/browser-loan/site-lists"]);
  const connect = lender.events.find((listener) => listener.event === "connect");
  expect(connect, "it listens for the realtime connection").toBeTruthy();
  expect(Vue.unref(connect.enabled)).toBe(true);
  connect.onEvent();
  await settle();
  await Vue.nextTick();
  expect(lender.requests.slice(before).map((request) => request.key).sort())
    .toEqual(["GET /api/vibe64/browser-loan", "GET /api/vibe64/browser-loan/site-lists"]);
});

it("Your browser keeps the person's unsaved site lists across a failed read on reconnect, and the next good one", async () => {
  let failing = false;
  const { view, events } = await yourBrowser({ answers: {
    "GET /api/vibe64/browser-loan/site-lists": () => (failing ? { ok: false, error: "The site lists could not be read." } : LISTS)
  } });
  textareas(view)[0].props["onUpdate:modelValue"]("shop.example");
  await Vue.nextTick();
  const connect = events.find((listener) => listener.event === "connect");
  failing = true;
  connect.onEvent();
  await settle();
  await Vue.nextTick();
  expect(textareas(view), "the form stays, with the person's edits in it").toHaveLength(2);
  expect(textareas(view)[0].props.modelValue).toBe("shop.example");
  expect(view.button("Save")).toBeTruthy();
  failing = false;
  connect.onEvent();
  await settle();
  await Vue.nextTick();
  expect(textareas(view)[0].props.modelValue, "a good read does not overwrite unsaved edits").toBe("shop.example");
  expect(textareas(view)[1].props.modelValue).toBe("bank.example");
});

it("Your browser shows the newest loan read: an older answer that comes last is dropped", async () => {
  const answers = [];
  let reads = 0;
  const { view, events } = await yourBrowser({ answers: {
    // The first read answers at once; each later one waits for the test.
    "GET /api/vibe64/browser-loan": () => ((reads += 1) === 1 ? { active: false } : new Promise((resolve) => { answers.push(resolve); }))
  } });
  const changed = events.find((listener) => listener.event === "vibe64.session.browser-loan");
  changed.onEvent();
  changed.onEvent();
  await settle();
  expect(answers).toHaveLength(2);
  answers[1]({ active: true, projectSlug: "shop", sessionId: "s1", endsAt: "2026-12-03T14:30:00Z", connected: true });
  await settle();
  answers[0]({ active: false });
  await settle();
  await Vue.nextTick();
  expect(view.text()).toMatch(/Lent to a session of shop until 14:31\./u);
  expect(view.text()).not.toMatch(/not lent to any session/u);

  changed.onEvent();
  await settle();
  answers[2]({ active: true, projectSlug: "shop", sessionId: "s1", endsAt: null, connected: true });
  await settle();
  await Vue.nextTick();
  expect(view.text()).toMatch(/Lent to a session of shop until you stop it\./u);
});

it("a loan that ends leaves a visible, dismissible line saying why, in the banner's own place", async () => {
  const member = browserLoan({ status: { ...LOAN } });
  const view = mount(Banner, { browserLoan: member });
  expect(view.all("v-alert")).toHaveLength(1);
  for (const [reason, words] of [
    ["expired", "The browser loan ended: it ran out of time."],
    ["disconnected", "The browser loan ended: the browser disconnected."],
    ["editor-restart", "The browser loan ended: the editor restarted."],
    ["session-archived", "The browser loan ended: the session was archived."],
    ["stopped", "The browser loan ended: it was stopped."]
  ]) {
    member.status.value = { ...LOAN };
    await Vue.nextTick();
    member.status.value = { active: false, canLend: true, lastEnd: { reason, at: "2026-12-03T14:00:00Z" } };
    await Vue.nextTick();
    expect(view.all("v-alert"), reason).toHaveLength(1);
    expect(view.text(view.all("v-alert")[0]), reason).toBe(words);
  }
  member.status.value = { ...LOAN };
  await Vue.nextTick();
  member.status.value = { active: false };
  await Vue.nextTick();
  expect(view.text(view.all("v-alert")[0]), "someone who may not lend is not told the reason").toBe("The browser loan has ended.");
  const [line] = view.all("v-alert");
  expect(line.props.closable).toBe(true);
  line.props["onClick:close"]();
  await Vue.nextTick();
  expect(view.all("v-alert"), "dismissed").toHaveLength(0);
});

it("a session that was never lent shows no ended line", async () => {
  const view = mount(Banner, { browserLoan: browserLoan({ status: { active: false, canLend: true, lastEnd: { reason: "expired", at: "2026-12-03T14:00:00Z" } } }) });
  expect(view.all("v-alert")).toHaveLength(0);
});

it("a banner that could not check keeps the reason a sentence of its own, whatever it ends with", async () => {
  const member = browserLoan({ status: null });
  member.loadError.value = "Failed to fetch";
  const view = mount(Banner, { browserLoan: member });
  expect(view.text()).toContain("to this session: Failed to fetch. It tries again every 30 seconds.");
  member.loadError.value = "The editor did not answer.";
  await Vue.nextTick();
  expect(view.text()).toContain("to this session: The editor did not answer. It tries again every 30 seconds.");
});

it("Saved. goes as soon as a list or the asking switch is edited again, and shows again if the edit is undone", async () => {
  const { view } = await yourBrowser({ answers: {
    "PUT /api/vibe64/browser-loan/site-lists": (body) => ({ ...LISTS, ...body })
  } });
  await view.button("Save").props.onClick();
  await Vue.nextTick();
  expect(view.text()).toMatch(/Saved\./u);
  textareas(view)[0].props["onUpdate:modelValue"]("shop.example");
  await Vue.nextTick();
  expect(view.text()).not.toMatch(/Saved\./u);
  textareas(view)[0].props["onUpdate:modelValue"]("");
  await Vue.nextTick();
  expect(view.text()).toMatch(/Saved\./u);
  view.all("v-switch")[0].props["onUpdate:modelValue"](false);
  await Vue.nextTick();
  expect(view.text()).not.toMatch(/Saved\./u);
});

it("Your browser does not say 'not lent' when the loan could not be read, and offers Try again", async () => {
  let failing = true;
  const { view } = await yourBrowser({ answers: {
    "GET /api/vibe64/browser-loan": () => (failing ? { ok: false, error: "The editor did not answer." } : { active: false })
  } });
  expect(view.text()).toContain("Could not check where your browser is lent.");
  expect(view.text()).toContain("The editor did not answer.");
  expect(view.text()).not.toMatch(/not lent to any session/u);
  failing = false;
  await view.button("Try again").props.onClick();
  await Vue.nextTick();
  expect(view.text()).toContain("Your browser is not lent to any session.");
  expect(view.text()).not.toContain("The editor did not answer.");
  expect(view.button("Try again")).toBeUndefined();
});

it("unreadable saved site lists offer to start again with empty ones, and Save then replaces them", async () => {
  const { view, requests } = await yourBrowser({ answers: {
    "GET /api/vibe64/browser-loan/site-lists": { ok: false, code: "vibe64_browser_site_lists_unreadable",
      error: "Your saved site lists can't be read. Start again with empty lists to replace them." },
    "PUT /api/vibe64/browser-loan/site-lists": (body) => ({ ...body, canLend: true })
  } });
  expect(view.text()).toContain("Your saved site lists can't be read.");
  expect(textareas(view)).toHaveLength(0);
  expect(view.button("Try again")).toBeTruthy();
  await view.button("Start with empty lists").props.onClick();
  await Vue.nextTick();
  expect(textareas(view)).toHaveLength(2);
  expect(textareas(view)[1].props.modelValue).toBe("");
  expect(view.text()).not.toContain("can't be read");
  await view.button("Save").props.onClick();
  await Vue.nextTick();
  expect(requests.at(-1)).toEqual({ key: "PUT /api/vibe64/browser-loan/site-lists", body: { allow: [], block: [], askBeforeNewSites: true } });
  expect(view.text()).toMatch(/Saved\./u);
});

it("any other failed read of the site lists offers no way to start again empty", async () => {
  const { view } = await yourBrowser({ answers: { "GET /api/vibe64/browser-loan/site-lists": { ok: false, error: "The editor did not answer." } } });
  expect(view.button("Try again")).toBeTruthy();
  expect(view.button("Start with empty lists")).toBeUndefined();
});
