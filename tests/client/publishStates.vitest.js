// The Packages page's states and refusals: what the person reads when a dialog is refused, still working, expired,
// or has nothing chosen, and that a failed load can be tried again.
import { readFileSync } from "node:fs";
import { createRenderer, createSSRApp, nextTick, ssrContextKey } from "vue";
import { renderToString } from "@vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, expect, it, vi } from "vitest";

// A real dialog draws its content only once mounted in a browser; here it is an element that always draws what it holds.
vi.mock("vuetify/components/VDialog", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    VDialog: defineComponent({
      inheritAttrs: false,
      props: { modelValue: Boolean },
      setup: (props, { attrs, slots }) => () => (props.modelValue ? h("dialog", attrs, slots.default?.()) : null)
    })
  };
});

import PublishPage from "../../packages/vibe64-publishing/src/client/PublishPage.vue";
import AddTargetDialog from "../../packages/vibe64-publishing/src/client/AddTargetDialog.vue";
import AndroidSdkLicenceDialog from "../../packages/vibe64-publishing/src/client/AndroidSdkLicenceDialog.vue";
import ConfirmPublishDialog from "../../packages/vibe64-publishing/src/client/ConfirmPublishDialog.vue";
import InstallOnPhoneDialog from "../../packages/vibe64-publishing/src/client/InstallOnPhoneDialog.vue";
import PublishingAccountsPanel from "../../packages/vibe64-publishing/src/client/PublishingAccountsPanel.vue";
import ReleaseDialog from "../../packages/vibe64-publishing/src/client/ReleaseDialog.vue";
import { PUBLISH_ACCOUNT_KINDS, PUBLISH_DESTINATION_CATALOG } from "../../packages/vibe64-publishing/src/shared/destinationCatalog.js";
import { VIBE64_DESTINATIONS } from "../../packages/vibe64-packaging/src/server/destinations/index.js";

const DESTINATIONS = PUBLISH_DESTINATION_CATALOG.map((entry) => ({ ...entry, packers: VIBE64_DESTINATIONS[entry.id].packers }));
const CLIENT = "../../packages/vibe64-publishing/src/client/";

let app;
const apps = [];
afterEach(() => {
  for (const each of apps.splice(0)) each.unmount();
  app = null;
});

function mount(component, props) {
  const node = () => ({});
  const renderer = createRenderer({ createComment: node, createElement: node, createText: node, setText() {}, setElementText() {},
    patchProp() {}, insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ ...component, render: () => null }, props);
  apps.push(app);
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return app._instance.setupState;
}

function render(component, props) {
  const view = createSSRApp(component, props);
  view.use(createVuetify({ ssr: true }));
  return renderToString(view);
}

// The component as it is once its setup state holds these values (a refs' values, set before it first renders).
function inState(component, patch) {
  return { ...component, setup(props, context) {
    const bindings = component.setup(props, context);
    patch(bindings);
    return bindings;
  } };
}

const PLAN = { planHash: `sha256:${"a".repeat(64)}`, planId: "aaaa", savedCommit: "c".repeat(40), tags: ["v1.2.0"],
  packages: [{ id: "sdk", version: "1.2.0" }], targets: [{ id: "sdk-npm", destination: "npm", package: "sdk", channel: null }],
  steps: [{ kind: "build", package: "sdk" }, { kind: "tag", tag: "v1.2.0" }, { kind: "publish", target: "sdk-npm" }] };
const UNLOCKED = { exists: true, unlocked: true, entries: [], recoveryKit: null };

function publishingState(overrides = {}) {
  return {
    ok: true,
    baseline: { supported: true, commit: "c".repeat(40), branch: "main", saved: true, pushed: true, remote: null, message: "" },
    packaging: { status: "ready", packages: [{ id: "sdk", label: "SDK", packer: "npm", version: "1.2.0" }], diagnostics: [], problem: "" },
    targets: [{ id: "sdk-npm", destination: "npm", package: "sdk", channel: null, account: "npm-local", settings: {}, latest: null }],
    keys: { exists: true, unlocked: false, entries: [], recoveryKit: null },
    toolchains: { java: { ready: false }, androidSdk: { ready: false }, androidLicence: null, install: null },
    checks: { status: "passed" },
    releases: [],
    activeRelease: null,
    destinations: DESTINATIONS,
    accountKinds: Object.values(PUBLISH_ACCOUNT_KINDS),
    accounts: [{ id: "npm-local", kind: "npm", label: "Local npm", address: "http://127.0.0.1:4873/" }],
    ...overrides
  };
}

it("a plan that changed under the confirmation is said to the person, not only closed", async () => {
  const said = "The plan changed since you reviewed it.";
  const call = vi.fn(async (suffix) => {
    if (suffix === "/confirmation") throw Object.assign(new Error(said), { code: "VIBE64_PUBLISH_CONFIRMATION_PLAN_CHANGED" });
    return { ok: true };
  });
  const changed = vi.fn();
  const dialog = mount(ConfirmPublishDialog, { modelValue: true, plan: PLAN, targetIds: [], state: publishingState({ keys: UNLOCKED }), call, onPlanChanged: changed });
  await dialog.publish();
  expect(changed).toHaveBeenCalledWith(said);

  const page = mount(PublishPage, { request: async () => publishingState(), dashboardContext: {} });
  page.dialogs.confirm = true;
  page.planAgain(said);
  expect(page.notice).toBe(said);
  expect(page.dialogs).toMatchObject({ confirm: false, release: true });
  page.planAgain();
  expect(page.notice, "a refusal without words still says why a new release opened").toMatch(/plan changed/u);
});

it("once the confirmation has unlocked the keys, a release that then fails does not ask for the passphrase again", async () => {
  let refused = true;
  const call = vi.fn(async (suffix) => {
    if (suffix === "/confirmation" && refused) throw new Error("The network went away.");
    return suffix === "/confirmation" ? { ok: true, token: "t".repeat(43) } : { ok: true, releaseId: "r-1" };
  });
  const dialog = mount(ConfirmPublishDialog, { modelValue: true, plan: PLAN, targetIds: ["sdk-npm"], state: publishingState(), call });
  dialog.passphrase = "correct horse battery";
  await dialog.publish();
  expect(dialog.error).toBe("The network went away.");
  expect(dialog.locked, "the keys are unlocked now, so the passphrase field goes away").toBe(false);
  refused = false;
  await dialog.publish();
  expect(call.mock.calls.map(([suffix]) => suffix)).toEqual(["/keys/unlock", "/confirmation", "/confirmation", "/releases"]);
});

it("the passphrase field says its twelve-character minimum, so a greyed Publish has a reason", async () => {
  const html = await render(ConfirmPublishDialog, { modelValue: true, plan: PLAN, targetIds: [], state: publishingState(), call: vi.fn() });
  expect(html).toContain("At least 12 characters");
  expect(html).toContain("unlocked for 15 minutes");
});

it("the destination tiles are buttons a screen reader announces as buttons, not list items", async () => {
  const html = await render(AddTargetDialog, { modelValue: true, state: publishingState(), call: vi.fn() });
  expect(html).toContain("publish-destination");
  expect(html).not.toContain('role="listitem"');
  expect(html).not.toContain('role="list"');
  expect(html).toContain('aria-label="Destinations"');
});

it("a Packages page that could not load says so with a way to try again", async () => {
  const hung = () => new Promise(() => {});
  const html = await render(inState(PublishPage, (bindings) => { bindings.loadError.value = "Publishing could not load."; }),
    { request: hung, dashboardContext: {} });
  expect(html).toContain("Publishing could not load.");
  expect(html).toContain("Try again");
  expect(html).toContain('data-test="retry-load"');

  let up = false;
  const request = vi.fn(async () => {
    if (!up) throw new Error("The editor is not answering.");
    return publishingState();
  });
  const page = mount(PublishPage, { request, dashboardContext: {} });
  await vi.waitFor(() => expect(page.loadError).toBe("The editor is not answering."));
  up = true;
  await page.refresh();
  expect(page.state).toBeTruthy();
  expect(page.loadError).toBe("");
});

it("the running spinner stands still for a person who asked for reduced motion", () => {
  const source = readFileSync(new URL(`${CLIENT}PublishPage.vue`, import.meta.url), "utf8");
  expect(source).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.publish-banner__spin\s*\{\s*animation: none;/u);
});

it("a phone share that ran out says so, and stops its countdown", async () => {
  vi.useFakeTimers();
  try {
    const call = vi.fn(async (suffix, { method = "POST" } = {}) => (method === "DELETE" ? { ok: true }
      : { ok: true, share: { id: "s1", url: "http://192.168.1.5:41000/s1/app.apk", expiresAt: new Date(Date.now() + 2000).toISOString() } }));
    const dialog = mount(InstallOnPhoneDialog, { modelValue: false, releaseId: "r-20261023-100000-abcdef", targetId: "app-phone", call });
    app._instance.props.modelValue = true;
    await vi.waitFor(() => expect(dialog.share?.id).toBe("s1"));
    expect(dialog.expired).toBe(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(dialog.share).toBe(null);
    expect(dialog.expired).toBe(true);
    expect(vi.getTimerCount(), "no countdown keeps running after the share ended").toBe(0);
    app._instance.props.modelValue = false;
    await nextTick();
    expect(dialog.expired, "closing forgets it").toBe(false);
  } finally {
    vi.useRealTimers();
  }
  const html = await render(inState(InstallOnPhoneDialog, (bindings) => { bindings.expired.value = true; }),
    { modelValue: true, releaseId: "r-20261023-100000-abcdef", targetId: "app-phone", call: vi.fn(() => new Promise(() => {})) });
  expect(html).toContain("This share ended after ten minutes");
  expect(html).toContain("Share again");
});

it("the Android tools download keeps its dialog open, says it is running, and starts once", async () => {
  const licence = { id: "android-sdk-license", hash: "sha256:licence", text: "Terms.", termsUrl: "https://developer.android.com/studio/terms",
    packages: ["platforms;android-37.0"] };
  let finish;
  const call = vi.fn((suffix, { method } = {}) => {
    if (method === "GET") return Promise.resolve({ ok: true, licence });
    if (suffix === "/toolchains/android") return new Promise((resolve, reject) => { finish = reject; });
    return Promise.resolve({ ok: true });
  });
  const dialog = mount(AndroidSdkLicenceDialog, { modelValue: false, state: publishingState(), call });
  app._instance.props.modelValue = true;
  await vi.waitFor(() => expect(dialog.licence).toEqual(licence));
  dialog.agreed = true;
  const first = dialog.install();
  await dialog.install();
  expect(dialog.downloading).toBe(true);
  expect(call.mock.calls.filter(([suffix]) => suffix === "/toolchains/android")).toHaveLength(1);
  await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
  finish(new Error("The download stopped."));
  await first;
  expect(dialog.downloading).toBe(false);
  expect(dialog.error).toBe("The download stopped.");

  const idle = await render(AndroidSdkLicenceDialog, { modelValue: true, state: publishingState(), call: vi.fn(() => new Promise(() => {})) });
  expect(idle).toContain('persistent="false"');
  const running = await render(inState(AndroidSdkLicenceDialog, (bindings) => { bindings.downloading.value = true; }),
    { modelValue: true, state: publishingState(), call: vi.fn(() => new Promise(() => {})) });
  expect(running).toContain('persistent="true"');
  expect(running).toContain("Downloading the tools");
});

const suggestion = { ok: true, notes: "", packages: [{ id: "sdk", label: "SDK", current: "1.2.0", released: false, external: false,
  suggestions: [{ kind: "patch", version: "1.2.1" }, { kind: "minor", version: "1.3.0" }, { kind: "major", version: "2.0.0" }] }] };

it("Release with every target unchecked plans nothing, instead of planning every target", async () => {
  const call = vi.fn(async () => ({ ok: true, plan: PLAN }));
  const dialog = mount(ReleaseDialog, { modelValue: false, state: publishingState(), call, dashboardContext: {} });
  dialog.selected = [];
  dialog.plan = PLAN;
  await dialog.review();
  expect(call, "an empty list would mean every target to the server").not.toHaveBeenCalled();
  expect(dialog.plan).toBe(null);
  expect(dialog.ready).toBe(false);
  expect(dialog.blockedHint).toBe("Choose at least one target to continue.");

  const html = await render(inState(ReleaseDialog, (bindings) => { bindings.step.value = 2; bindings.selected.value = []; }),
    { modelValue: true, state: publishingState(), call, dashboardContext: {} });
  expect(html).toContain("Choose at least one target to see what happens.");
});

it("an older plan answer never replaces the newer one", async () => {
  const asked = [];
  const call = vi.fn(() => new Promise((resolve) => asked.push(resolve)));
  const dialog = mount(ReleaseDialog, { modelValue: false, state: publishingState(), call, dashboardContext: {} });
  dialog.selected = ["sdk-npm"];
  const older = dialog.review();
  const newer = dialog.review();
  asked[1]({ ok: true, plan: { ...PLAN, planId: "newer" } });
  await newer;
  asked[0]({ ok: true, plan: { ...PLAN, planId: "older" } });
  await older;
  expect(dialog.plan.planId).toBe("newer");
});

it("Save in the Release dialog shows it is working, shows a refusal, and is not sent twice", async () => {
  let refuse;
  const requestSaveWork = vi.fn(() => new Promise((resolve, reject) => { refuse = reject; }));
  const dialog = mount(ReleaseDialog, { modelValue: false, state: publishingState(), call: vi.fn(), dashboardContext: { sessionId: "s1", requestSaveWork } });
  const first = dialog.save();
  await dialog.save();
  expect(dialog.busy).toBe("save");
  expect(requestSaveWork).toHaveBeenCalledTimes(1);
  refuse(new Error("Your session is behind main. Update it, then Save."));
  await first;
  expect(dialog.busy).toBe("");
  expect(dialog.error).toBe("Your session is behind main. Update it, then Save.");
});

it("Write waits for a line in What's new, and says so", async () => {
  const dialog = mount(ReleaseDialog, { modelValue: false, state: publishingState(), call: vi.fn(), dashboardContext: { sessionId: "s1" } });
  dialog.suggestion = suggestion;
  dialog.versions = { sdk: "1.2.1" };
  dialog.notes = "  ";
  expect(dialog.needsWriting).toBe(true);
  expect(dialog.cannotWrite).toBe(true);
  dialog.notes = "- Fixes the login.";
  expect(dialog.cannotWrite).toBe(false);

  const html = await render(inState(ReleaseDialog, (bindings) => {
    bindings.suggestion.value = suggestion;
    bindings.versions.value = { sdk: "1.2.1" };
    bindings.notes.value = "";
  }), { modelValue: true, state: publishingState(), call: vi.fn(() => new Promise(() => {})), dashboardContext: { sessionId: "s1" } });
  expect(html).toContain("Add a line about what changed.");
});

it("an error from Add account shows under the form that caused it, and Cancel clears it", async () => {
  const state = publishingState({ keys: UNLOCKED });
  const html = await render(inState(PublishingAccountsPanel, (bindings) => {
    bindings.adding.value = true;
    bindings.error.value = "Paste the whole token, not part of it.";
  }), { modelValue: true, state, call: vi.fn() });
  const message = html.indexOf("Paste the whole token, not part of it.");
  expect(message).toBeGreaterThan(-1);
  expect(message, "above the recovery kit, beside the form").toBeLessThan(html.indexOf("Recovery kit"));
  expect(html.split("Paste the whole token, not part of it.")).toHaveLength(2);

  const panel = mount(PublishingAccountsPanel, { state, call: vi.fn() });
  panel.startAdding("npm");
  panel.error = "Paste the whole token, not part of it.";
  panel.cancelAdding();
  expect([panel.adding, panel.error]).toEqual([false, ""]);
});
