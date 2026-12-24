// The Packages page: it reads the project's publishing state, shows each target
// with what it still needs, and publishes only through the person's own
// confirmation (unlock, open the confirmation, redeem it) for the plan shown.
import { createRenderer, createSSRApp, nextTick, onServerPrefetch, ssrContextKey } from "vue";
import { renderToString } from "@vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, expect, it, vi } from "vitest";

import PublishPage from "../../packages/vibe64-publishing/src/client/PublishPage.vue";
import AndroidSdkLicenceDialog from "../../packages/vibe64-publishing/src/client/AndroidSdkLicenceDialog.vue";
import ConfirmPublishDialog from "../../packages/vibe64-publishing/src/client/ConfirmPublishDialog.vue";
import InstallOnPhoneDialog from "../../packages/vibe64-publishing/src/client/InstallOnPhoneDialog.vue";
import PublishingAccountsPanel from "../../packages/vibe64-publishing/src/client/PublishingAccountsPanel.vue";
import RecoveryKitDialog from "../../packages/vibe64-publishing/src/client/RecoveryKitDialog.vue";
import ReleaseDialog from "../../packages/vibe64-publishing/src/client/ReleaseDialog.vue";
import { lastFailure } from "../../packages/vibe64-publishing/src/client/publishFormat.js";
import AndroidSideloadCard from "../../packages/vibe64-publishing/src/client/cards/AndroidSideloadCard.vue";
import TargetCard from "../../packages/vibe64-publishing/src/client/cards/TargetCard.vue";
import NpmCard from "../../packages/vibe64-publishing/src/client/cards/NpmCard.vue";
import { PUBLISH_ACCOUNT_KINDS, PUBLISH_DESTINATION_CATALOG } from "../../packages/vibe64-publishing/src/shared/destinationCatalog.js";
import { VIBE64_DESTINATIONS } from "../../packages/vibe64-packaging/src/server/destinations/index.js";

// As the service sends them: the catalog with each destination's own packers.
const DESTINATIONS = PUBLISH_DESTINATION_CATALOG.map((entry) => ({ ...entry, packers: VIBE64_DESTINATIONS[entry.id].packers }));

// Every mounted component, unmounted after its test; `app` is the last one, whose props a test changes.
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

const PLAN = { planHash: `sha256:${"a".repeat(64)}`, planId: "aaaa", savedCommit: "c".repeat(40), tags: ["v1.2.0"],
  packages: [{ id: "sdk", version: "1.2.0" }], targets: [{ id: "sdk-npm", destination: "npm", package: "sdk", channel: null }],
  steps: [{ kind: "build", package: "sdk" }, { kind: "tag", tag: "v1.2.0" }, { kind: "publish", target: "sdk-npm" }] };

function publishingState(overrides = {}) {
  return {
    ok: true,
    baseline: { supported: true, commit: "c".repeat(40), branch: "main", saved: true, pushed: true, remote: null, message: "" },
    packaging: { status: "ready", packages: [{ id: "sdk", label: "SDK", packer: "npm", version: "1.2.0" }, { id: "app", label: "Notes", packer: "capacitor", version: "1.0.0", applicationName: "Notes" }], diagnostics: [], problem: "" },
    targets: [{ id: "sdk-npm", destination: "npm", package: "sdk", channel: null, account: "npm-local", settings: { registry: "http://127.0.0.1:4873/" }, latest: null }],
    keys: { exists: true, unlocked: false, entries: [], recoveryKit: null },
    toolchains: { java: { ready: false }, androidSdk: { ready: false }, androidLicence: null, install: null },
    checks: { status: "passed" },
    releases: [],
    activeRelease: null,
    destinations: DESTINATIONS,
    accountKinds: Object.values(PUBLISH_ACCOUNT_KINDS),
    accounts: [{ id: "npm-local", kind: "npm", label: "Local npm", address: "http://127.0.0.1:4873/" }],
    share: { sharing: false },
    ...overrides
  };
}

it("is the Packages page: its header names it as its Dashboard link does, where it was Publish", async () => {
  const html = await render(PublishPage, { request: vi.fn(async () => publishingState()), dashboardContext: {} });
  expect(html).toMatch(/<h2 class="vibe64-dashboard-page-header__title"[^>]*>Packages<\/h2>/u);
  expect(html).not.toMatch(/__title"[^>]*>Publish</u);
});

it("never shows a request to publish: no assistant asks to (the owner, 22 Dec 2026), whatever the state carries", async () => {
  const asked = { planHash: PLAN.planHash, planId: "aaaa", targetIds: ["sdk-npm"], requestedBy: "assistant" };
  // The page as a server renders it once its state has loaded.
  const loaded = { ...PublishPage, setup(props, context) {
    onServerPrefetch(() => new Promise((resolve) => setTimeout(resolve)));
    return PublishPage.setup(props, context);
  } };
  const html = await render(loaded, { request: vi.fn(async () => publishingState({ pendingConfirmation: asked })), dashboardContext: {} });
  expect(html).toContain("Releases use your saved work");
  expect(html).not.toMatch(/asked to publish|Colleague asked/u);
});

it("reads the project's publishing state", async () => {
  const page = mount(PublishPage, { request: vi.fn(async () => publishingState()), dashboardContext: { sessionId: "s1" } });
  await vi.waitFor(() => expect(page.state).toBeTruthy());
  expect(page.targets.map((target) => target.id)).toEqual(["sdk-npm"]);
  expect(page.activityByTarget["sdk-npm"]).toEqual({ running: false, version: "", failure: null });
});

it("publishes only by unlocking, opening the person's confirmation and redeeming it for the shown plan", async () => {
  const sequence = [];
  const call = vi.fn(async (suffix, { body } = {}) => {
    sequence.push([suffix, body]);
    if (suffix === "/confirmation") return { ok: true, token: "t".repeat(43) };
    if (suffix === "/releases") return { ok: true, releaseId: "r-1" };
    return { ok: true };
  });
  const dialog = mount(ConfirmPublishDialog, { modelValue: true, plan: PLAN, targetIds: ["sdk-npm"], state: publishingState(), call });
  await nextTick();
  dialog.passphrase = "correct horse battery";
  await dialog.publish();
  expect(sequence.map(([suffix]) => suffix)).toEqual(["/keys/unlock", "/confirmation", "/releases"]);
  expect(sequence[1][1]).toEqual({ planHash: PLAN.planHash, targetIds: ["sdk-npm"], acknowledged: [] });
  expect(sequence[2][1]).toMatchObject({ planHash: PLAN.planHash, token: "t".repeat(43) });
  expect(dialog.passphrase).toBe("");
});

it("shows a changed plan instead of publishing it", async () => {
  const call = vi.fn(async (suffix) => {
    if (suffix === "/confirmation") throw Object.assign(new Error("The plan changed since you reviewed it."), { code: "VIBE64_PUBLISH_CONFIRMATION_PLAN_CHANGED" });
    return { ok: true };
  });
  const dialog = mount(ConfirmPublishDialog, { modelValue: true, plan: PLAN, targetIds: [], state: publishingState({ keys: { exists: true, unlocked: true, entries: [] } }), call });
  await dialog.publish();
  expect(call.mock.calls.map(([suffix]) => suffix)).toEqual(["/confirmation"]);
  expect(dialog.error).toMatch(/plan changed/u);
});

it("walks a phone target through tools, install key and recovery kit before it offers the QR", async () => {
  const installKey = { entryId: "android-sideload:app", exists: false, coveredByRecoveryKit: false };
  const target = { id: "app-android-sideload", destination: "android-sideload", package: "app", settings: {}, latest: null, installKey };
  const fresh = await render(AndroidSideloadCard, { target, toolchains: {} });
  expect(fresh).toContain("Android build tools");
  expect(fresh).toContain("Install key");
  expect(fresh).toContain("Recovery kit");
  expect(fresh).not.toContain("Install on phone");

  const sdkSaid = "sdkmanager finished without installing platforms;android-37.0 into /tools/android-sdk.";
  const unfinished = await render(AndroidSideloadCard, {
    target,
    toolchains: { java: { ready: true }, androidSdk: { ready: false }, install: { status: "failed", message: sdkSaid } }
  });
  expect(unfinished, "a download that left a part out says so, and the tools stay not ready").toContain(`The download did not finish: ${sdkSaid}`);
  expect(unfinished).not.toContain("Java and the Android SDK are ready.");

  const tools = { java: { ready: true }, androidSdk: { ready: true } };
  const keyed = { ...target, settings: { certificateSha256: "ab".repeat(32) }, installKey: { ...installKey, exists: true } };
  const uncovered = await render(AndroidSideloadCard, { target: keyed, toolchains: tools });
  expect(uncovered, "a kit the server says lacks this key is not enough").toContain("Without it, a lost key means reinstalling the app.");
  expect(uncovered).not.toContain("Your kit holds this key.");

  const ready = await render(AndroidSideloadCard, {
    target: { ...keyed, installKey: { ...installKey, exists: true, coveredByRecoveryKit: true }, latest: { version: "1.0.0", at: "2026-10-23T11:00:00Z", downloadable: true, releaseId: "r-1", proof: { sha256: `sha256:${"d".repeat(64)}`, size: 4_200_000 } } },
    toolchains: tools
  });
  expect(ready).not.toContain("One-time setup");
  expect(ready).toContain("Install on phone");
  expect(ready).toContain("1.0.0");
  expect(ready).toContain("4.0 MB");
});

it("shows where an npm target publishes and that it has not published yet", async () => {
  const html = await render(NpmCard, {
    target: publishingState().targets[0],
    destination: { ...DESTINATIONS.find((entry) => entry.id === "npm"), accountKind: "npm" },
    accounts: publishingState().accounts
  });
  expect(html).toContain(">127.0.0.1:4873<");
  expect(html).toContain("Not published yet");
  expect(html).toContain("Local npm");
});

it("offers first the destinations this project can use, and says why the others wait", async () => {
  const state = publishingState({ targets: [], packaging: { status: "ready", packages: [{ id: "py", label: "Py", packer: "python-dist", version: "1.0.0" }], diagnostics: [], problem: "" } });
  const page = mount(PublishPage, { request: async () => state });
  await vi.waitFor(() => expect(page.state).toBeTruthy());
  expect(page.startDestinations.map((entry) => [entry.id, entry.availability.reason])).toEqual([
    ["pypi", ""],
    ["android-sideload", "Needs an app package in Packaging"],
    ["github-releases", "Needs this project's repository on GitHub"],
    ["npm", "Needs a JavaScript package in Packaging"]
  ]);

  const webOnly = publishingState({ targets: [], baseline: { ...state.baseline, remote: { githubRepository: "ada/notes" } },
    packaging: { status: "ready", packages: [{ id: "web", label: "Web", packer: "web-bundle", version: null }], diagnostics: [], problem: "" } });
  const webPage = mount(PublishPage, { request: async () => webOnly });
  await vi.waitFor(() => expect(webPage.state).toBeTruthy());
  expect(webPage.startDestinations.find((entry) => entry.id === "github-releases").availability.reason, "GitHub Releases takes what its destination takes")
    .toBe("Needs a package in Packaging");
});

it("marks a target whose newest release failed, until a later release publishes it", () => {
  const target = { id: "sdk-npm", latest: { version: "1.0.0", at: "2026-10-23T09:00:00Z" } };
  const failed = { id: "r-2", kind: "release", status: "failed", createdAt: "2026-10-23T10:00:00Z", finishedAt: "2026-10-23T10:01:00Z",
    steps: [{ id: "build:sdk", status: "failed" }, { id: "publish:sdk-npm", status: "pending" }], targets: {}, error: { message: "Build failed with exit code 1." } };
  expect(lastFailure(target, [failed])).toMatchObject({ release: { id: "r-2" }, message: "Build failed with exit code 1." });
  const dryRun = { ...failed, id: "r-3", kind: "dry-run" };
  expect(lastFailure(target, [dryRun])).toBe(null);
  expect(lastFailure({ ...target, latest: { ...target.latest, at: "2026-10-23T11:00:00Z" } }, [failed])).toBe(null);
});

it("lets a saved version nobody has published go out as it is, without a session", async () => {
  const suggestion = { ok: true, notes: "- Fix", packages: [{ id: "sdk", label: "SDK", current: "1.2.0", released: false, external: false,
    suggestions: [{ kind: "patch", version: "1.2.1" }, { kind: "minor", version: "1.3.0" }, { kind: "major", version: "2.0.0" }] }] };
  const calls = [];
  const call = vi.fn(async (suffix) => {
    calls.push(suffix);
    if (suffix === "/release/suggestion") return suggestion;
    if (suffix === "/plan") return { ok: true, plan: PLAN };
    return { ok: true };
  });
  const dialog = mount(ReleaseDialog, { modelValue: false, state: publishingState(), call, dashboardContext: {} });
  app._instance.props.modelValue = true;
  await vi.waitFor(() => expect(dialog.suggestion).toBeTruthy());
  expect(dialog.choicesFor(suggestion.packages[0]).map((choice) => choice.kind)).toEqual(["as saved", "patch", "minor", "major"]);
  expect(dialog.versions).toEqual({ sdk: "1.2.0" });
  expect(dialog.needsWriting).toBe(false);
  dialog.versions.sdk = "1.2.1";
  expect(dialog.needsWriting).toBe(true);
  expect(dialog.unreleasedSaved).toBe(true);
  await dialog.releaseAsSaved();
  expect(dialog.versions).toEqual({ sdk: "1.2.0" });
  expect(calls).not.toContain("/release/prepare");
  expect(dialog.planSteps.map((entry) => entry.id)).toEqual(["build:sdk", "tag:v1.2.0", "publish:sdk-npm"]);
  // The dialog shows the plan's own steps, including the content an app is built from.
  dialog.plan = { ...PLAN, packages: [{ id: "web", version: null }, { id: "app", version: "1.0.0" }], tags: ["v1.0.0"],
    targets: [{ id: "app-phone", destination: "android-sideload", package: "app", channel: null }],
    steps: [{ kind: "build", package: "web" }, { kind: "build", package: "app" }, { kind: "tag", tag: "v1.0.0" }, { kind: "publish", target: "app-phone" }] };
  expect(dialog.planSteps.map((entry) => entry.id)).toEqual(["build:web", "build:app", "tag:v1.0.0", "publish:app-phone"]);

  const released = { ...suggestion.packages[0], released: true };
  expect(dialog.choicesFor(released).map((choice) => choice.kind)).toEqual(["patch", "minor", "major"]);
});

it("shows each file's own sha256 when the destination read back named files", async () => {
  const a = "1".repeat(64);
  const b = "2".repeat(64);
  const html = await render(TargetCard, {
    target: { id: "kit-pypi", destination: "pypi", package: "kit", latest: { version: "2.0.0", at: new Date().toISOString(), checksum: `sha256:${"9".repeat(64)}`,
      proof: { project: "kit", files: [{ name: "kit-2.0.0-py3-none-any.whl", sha256: `sha256:${a}` }, { name: "kit-2.0.0.tar.gz", sha256: `sha256:${b}` }] } } },
    destination: { label: "PyPI" }
  });
  expect(html).toContain("kit-2.0.0-py3-none-any.whl");
  expect(html).toContain(`sha256 ${a.slice(0, 12)}`);
  expect(html).toContain(`sha256 ${b.slice(0, 12)}`);
  expect(html).not.toContain("9".repeat(12));
});

const TOOLCHAIN_NOTICE = { id: "toolchain-unchanged", label: "Tools since the last release", severity: "ack", ok: false,
  message: "Changed since the last release: node 24.1.0 → 26.5.0." };
const UNLOCKED = { exists: true, unlocked: true, entries: [], recoveryKit: null };

// The page's state once it has loaded, and its request seeing /plan answer this plan.
async function loadedPage(plan) {
  const request = vi.fn(async (suffix) => (suffix === "/plan" ? { ok: true, plan } : publishingState()));
  const page = mount(PublishPage, { request, dashboardContext: {} });
  await vi.waitFor(() => expect(page.state).toBeTruthy());
  return { page, request };
}

it("finishing a release asks again for what the plan's checks now mark, and confirms nothing until the person does", async () => {
  const release = { id: "r-20261023-100000-abcdef", kind: "release", status: "partial", planHash: PLAN.planHash,
    steps: [{ id: "build:sdk", status: "done" }, { id: "publish:sdk-npm", status: "failed" }] };
  const { page, request } = await loadedPage({ ...PLAN, preflight: { checks: [TOOLCHAIN_NOTICE], blocked: false, acknowledgementsNeeded: [TOOLCHAIN_NOTICE.id] } });
  await page.resume(release);
  expect(request).toHaveBeenCalledWith("/plan", { method: "POST", body: { targetIds: ["sdk-npm"] } });
  expect(page.dialogs.confirm).toBe(true);

  const sequence = [];
  const call = vi.fn(async (suffix, { body } = {}) => {
    sequence.push([suffix, body]);
    return suffix === "/confirmation" ? { ok: true, token: "t".repeat(43) } : { ok: true, releaseId: release.id };
  });
  const { plan, targetIds, acknowledged } = page.confirmation;
  const dialog = mount(ConfirmPublishDialog, { modelValue: true, plan, targetIds, acknowledged, state: publishingState({ keys: UNLOCKED }), call });
  await dialog.publish();
  expect(sequence, "nothing is confirmed while the amber notice waits for the person").toEqual([]);
  expect(dialog.toAcknowledge.map(({ id }) => id)).toEqual([TOOLCHAIN_NOTICE.id]);
  dialog.understood = [TOOLCHAIN_NOTICE.id];
  await dialog.publish();
  expect(sequence.map(([suffix]) => suffix)).toEqual(["/confirmation", "/releases"]);
  expect(sequence[0][1]).toEqual({ planHash: PLAN.planHash, targetIds: ["sdk-npm"], acknowledged: [TOOLCHAIN_NOTICE.id] });

  // A red line stops it: the confirmation shows it and sends nothing.
  const blocking = { id: "baseline-saved-pushed", label: "Saved and pushed baseline", severity: "block", ok: false, message: "Push the saved baseline before releasing." };
  const stopped = mount(ConfirmPublishDialog, { modelValue: true, plan: { ...PLAN, preflight: { checks: [blocking], blocked: true, acknowledgementsNeeded: [] } },
    targetIds, state: publishingState({ keys: UNLOCKED }), call });
  await stopped.publish();
  expect(sequence).toHaveLength(2);
  expect(stopped.blocking.map(({ message }) => message)).toEqual([blocking.message]);
});

it("finishing a release whose plan changed opens a new release and says why", async () => {
  const { page } = await loadedPage({ ...PLAN, planHash: `sha256:${"b".repeat(64)}` });
  await page.resume({ id: "r-20261023-100000-abcdef", planHash: PLAN.planHash, steps: [{ id: "publish:sdk-npm", status: "failed" }] });
  expect(page.dialogs).toMatchObject({ release: true, confirm: false });
  expect(page.notice).toBe("This release's plan changed since you confirmed it, so here is a new release from the saved work.");
});

it("reads the page's state when it is shown, and again each time it is shown again", async () => {
  const request = vi.fn(async () => publishingState());
  const page = mount(PublishPage, { request, dashboardContext: { active: false } });
  await nextTick();
  expect(request).not.toHaveBeenCalled();
  app._instance.props.dashboardContext = { active: true };
  await vi.waitFor(() => expect(page.state).toBeTruthy());
  expect(request).toHaveBeenCalledTimes(1);
  app._instance.props.dashboardContext = { active: false };
  await nextTick();
  app._instance.props.dashboardContext = { active: true };
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
});

it("says the recovery kit holds every key only when there is a kit and it does", () => {
  const note = (keys) => mount(PublishingAccountsPanel, { state: publishingState({ keys }), call: vi.fn() }).kitNote;
  const savedAt = new Date(Date.now() - 3_600_000).toISOString();
  const account = { id: "account:npm-local", kind: "account", coveredByRecoveryKit: false };
  expect(note({ ...UNLOCKED, entries: [account] })).toEqual({ title: "No recovery kit yet", lines: ["Save a new kit so it holds every key."] });
  expect(note(UNLOCKED)).toEqual({ title: "No recovery kit yet", lines: [] });
  expect(note({ ...UNLOCKED, entries: [{ ...account, coveredByRecoveryKit: true }], recoveryKit: { createdAt: savedAt } }).lines)
    .toEqual(["Holds every key. Keep it somewhere safe off this computer."]);
  const installKey = { id: "android-sideload:app", kind: "android-sideload-key", coveredByRecoveryKit: false };
  const stale = note({ ...UNLOCKED, entries: [installKey], recoveryKit: { createdAt: savedAt } });
  expect(stale.title).toBe("Your recovery kit is out of date");
  expect(stale.lines).toEqual(["Save a new kit: an install key is not in it yet.", expect.stringMatching(/^Last saved /u)]);
});

it("Replace token names the account it replaces; Add account names none", async () => {
  const call = vi.fn(async () => ({ ok: true }));
  const state = publishingState({ keys: UNLOCKED });
  const panel = mount(PublishingAccountsPanel, { state, call });
  panel.startReplacing(state.accounts[0]);
  panel.form.token = "npm_NEWTOKEN0";
  await panel.addAccount();
  expect(call).toHaveBeenLastCalledWith("/accounts", { body: expect.objectContaining({ replace: "npm-local", kind: "npm", token: "npm_NEWTOKEN0" }) });
  panel.startAdding("npm");
  panel.form.token = "npm_OTHERTOKEN";
  await panel.addAccount();
  expect(call.mock.lastCall[1].body).not.toHaveProperty("replace");
});

it("closing Install on my phone while its share is starting stops the share once it has started", async () => {
  vi.useFakeTimers();
  try {
    let shared;
    const call = vi.fn((suffix, { method = "POST" } = {}) => (method === "DELETE" ? Promise.resolve({ ok: true }) : new Promise((resolve) => { shared = resolve; })));
    const dialog = mount(InstallOnPhoneDialog, { modelValue: false, releaseId: "r-20261023-100000-abcdef", targetId: "app-phone", call });
    app._instance.props.modelValue = true;
    await nextTick();
    expect(call).toHaveBeenCalledTimes(1);
    app._instance.props.modelValue = false;
    await nextTick();
    shared({ ok: true, share: { id: "share-1", url: "http://192.168.1.5:41000/s/app.apk", expiresAt: new Date(Date.now() + 600_000).toISOString() } });
    await vi.waitFor(() => expect(call).toHaveBeenLastCalledWith("/share", { method: "DELETE", body: { shareId: "share-1" }, refreshAfter: false }));
    expect(dialog.share).toBe(null);
    expect(vi.getTimerCount(), "no countdown runs on after the dialog closed").toBe(0);
  } finally {
    vi.useRealTimers();
  }
});

// An abandoned share's answer cleared the newer share's spinner (offering Share again while it was still starting),
// and its failure showed under the newer share.
it("a share started before Install on my phone was reopened changes nothing the newer share shows", async () => {
  vi.useFakeTimers();
  try {
    const asked = [];
    const call = vi.fn((suffix, { method = "POST" } = {}) => {
      if (method === "DELETE") return Promise.resolve({ ok: true });
      const entry = {};
      entry.promise = new Promise((resolve, reject) => {
        entry.resolve = resolve;
        entry.reject = reject;
      });
      asked.push(entry);
      return entry.promise;
    });
    const dialog = mount(InstallOnPhoneDialog, { modelValue: false, releaseId: "r-20261023-100000-abcdef", targetId: "app-phone", call });
    for (const open of [true, false, true, false, true]) {
      app._instance.props.modelValue = open;
      await nextTick();
    }
    expect(asked).toHaveLength(3);
    const answer = (url) => ({ ok: true, share: { url, expiresAt: new Date(Date.now() + 600_000).toISOString() } });
    asked[0].resolve(answer("http://192.168.1.5:41000/s/first.apk"));
    asked[1].reject(new Error("The network went away."));
    // Both abandoned answers are handled: their promises have settled, and no microtask they queued is still waiting.
    await Promise.allSettled([asked[0].promise, asked[1].promise]);
    await vi.advanceTimersByTimeAsync(0);
    expect([dialog.busy, dialog.error, dialog.share]).toEqual([true, "", null]);
    asked[2].resolve(answer("http://192.168.1.5:41000/s/newest.apk"));
    await vi.waitFor(() => expect(dialog.share?.url).toBe("http://192.168.1.5:41000/s/newest.apk"));
    expect([dialog.busy, dialog.error]).toEqual([false, ""]);
  } finally {
    vi.useRealTimers();
  }
});

// Closing the dialog cleared what it showed only once its DELETE answered, so a share started by reopening it meanwhile
// was shown, then cleared while it was live; and the DELETE named no share, so one reaching the server after the newer
// start stopped the newer share. It names the share it stops, and the dialog forgets that share before sending it.
it("closing and reopening Install on my phone stops only the closed share and keeps showing the newer one", async () => {
  vi.useFakeTimers();
  try {
    const starts = [];
    const stops = [];
    const call = vi.fn((suffix, { method = "POST" } = {}) => new Promise((resolve) => (method === "DELETE" ? stops : starts).push(resolve)));
    const dialog = mount(InstallOnPhoneDialog, { modelValue: false, releaseId: "r-20261023-100000-abcdef", targetId: "app-phone", call });
    const answer = (id) => ({ ok: true, share: { id, url: `http://192.168.1.5:41000/${id}/app.apk`, expiresAt: new Date(Date.now() + 600_000).toISOString() } });
    app._instance.props.modelValue = true;
    await nextTick();
    starts[0](answer("first"));
    await vi.waitFor(() => expect(dialog.share?.id).toBe("first"));
    app._instance.props.modelValue = false;
    await nextTick();
    app._instance.props.modelValue = true;
    await nextTick();
    expect(call).toHaveBeenNthCalledWith(2, "/share", { method: "DELETE", body: { shareId: "first" }, refreshAfter: false });
    starts[1](answer("second"));
    await vi.waitFor(() => expect(dialog.share?.id).toBe("second"));
    stops[0]({ ok: true, share: { sharing: true, id: "second" } });
    await vi.advanceTimersByTimeAsync(0); // the closed share's stop has answered, and nothing it queued is still waiting
    expect(dialog.share?.id).toBe("second");
    expect(dialog.qr).not.toBe("");
    expect(call).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it("saves the recovery kit only under two matching passphrases, and says how many keys a restore brought back", async () => {
  const downloaded = [];
  vi.stubGlobal("document", { body: { append() {} }, createElement: () => ({ click() { downloaded.push(this.download); }, remove() {} }) });
  vi.stubGlobal("FileReader", class {
    readAsDataURL() {
      this.result = "data:application/octet-stream;base64,a2l0";
      this.onload();
    }
  });
  try {
    const call = vi.fn(async (suffix) => (suffix === "/recovery-kit"
      ? { ok: true, data: "a2l0", fileName: "vibe64-recovery-kit.age" }
      : { ok: true, restored: ["account:npm-local", "android-sideload:app"] }));
    const dialog = mount(RecoveryKitDialog, { modelValue: true, state: publishingState(), call });
    dialog.passphrase = "correct horse battery";
    dialog.repeat = "correct horse batterY";
    await dialog.save();
    expect(dialog.error).toBe("The two passphrases differ.");
    expect(call).not.toHaveBeenCalled();
    dialog.repeat = "correct horse battery";
    await dialog.save();
    expect(call).toHaveBeenCalledWith("/recovery-kit", { body: { passphrase: "correct horse battery" } });
    expect(downloaded).toEqual(["vibe64-recovery-kit.age"]);
    expect([dialog.passphrase, dialog.repeat]).toEqual(["", ""]);
    dialog.passphrase = "the kit passphrase";
    dialog.file = { name: "vibe64-recovery-kit.age" };
    await dialog.restore();
    expect(call).toHaveBeenLastCalledWith("/recovery-kit/restore", { body: { data: "a2l0", passphrase: "the kit passphrase" } });
    expect(dialog.done).toBe("Restored 2 keys.");
  } finally {
    vi.unstubAllGlobals();
  }
});

it("downloads the Android tools only after recording the person's acceptance of the licence shown, once", async () => {
  const licence = { id: "android-sdk-license", hash: "sha256:licence", text: "Terms.", termsUrl: "https://developer.android.com/studio/terms",
    packages: ["platforms;android-37.0"] };
  const call = vi.fn(async (suffix, { method } = {}) => (method === "GET" ? { ok: true, licence } : { ok: true }));
  const dialog = mount(AndroidSdkLicenceDialog, { modelValue: false, state: publishingState(), call });
  app._instance.props.modelValue = true;
  await vi.waitFor(() => expect(dialog.licence).toEqual(licence));
  await dialog.install();
  expect(call.mock.calls.slice(1).map(([suffix, options]) => [suffix, options?.body])).toEqual([
    ["/toolchains/android/licence", { id: licence.id, hash: licence.hash }],
    ["/toolchains/android", undefined]
  ]);
  call.mockClear();
  app._instance.props.state = publishingState({ toolchains: { ...publishingState().toolchains, androidLicence: { hash: licence.hash } } });
  await dialog.install();
  expect(call.mock.calls.map(([suffix]) => suffix), "a licence already accepted is not accepted again").toEqual(["/toolchains/android"]);
});
