import * as Vue from "vue";
import { afterEach, expect, it, vi } from "vitest";
import { allNodes, compileClientRender, createTreeRenderer } from "./helpers/compiledComponent.js";

import PublishingAccountsPanel from "../../packages/vibe64-publishing/src/client/PublishingAccountsPanel.vue";
import RecoveryKitDialog from "../../packages/vibe64-publishing/src/client/RecoveryKitDialog.vue";
import ReleaseDialog from "../../packages/vibe64-publishing/src/client/ReleaseDialog.vue";

// The Packages page's smaller states, rendered as a person reads them: the recovery kit's count agrees with the keys
// it holds, Release says why step 1 has no package to version, and removing an account asks first, naming the targets
// that publish with it. Each Vuetify element stays a plain node carrying its props, which a test reads and presses.
const CLIENT = new URL("../../packages/vibe64-publishing/src/client/", import.meta.url);
for (const [component, file] of [[PublishingAccountsPanel, "PublishingAccountsPanel.vue"], [RecoveryKitDialog, "RecoveryKitDialog.vue"], [ReleaseDialog, "ReleaseDialog.vue"]]) {
  compileClientRender(component, new URL(file, CLIENT).pathname, file);
}

const textOf = (node) => allNodes(node).map((one) => one.text ?? "").join("").replace(/\s+/gu, " ").trim();

const apps = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
});

/** `component` rendered with reactive `props`; `root` is what it shows. */
function mount(component, initial) {
  const props = Vue.reactive(initial);
  const root = { children: [], parent: null, props: {}, tag: "root" };
  const app = createTreeRenderer({ camelizeProps: true }).createApp({ render: () => Vue.h(component, props) });
  app.config.warnHandler = (message) => {
    if (!/Failed to resolve component: v-/u.test(message)) throw new Error(`Unexpected Vue warning: ${message}`);
  };
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.mount(root);
  apps.push(app);
  const button = (label) => allNodes(root).find((one) => one.tag === "v-btn" && (textOf(one) === label || one.props.ariaLabel === label));
  return { props, root, button, text: () => textOf(root) };
}

const settle = async () => {
  for (let index = 0; index < 5; index += 1) await Vue.nextTick();
};

function publishingState(overrides = {}) {
  return {
    baseline: { supported: true, commit: "c".repeat(40), branch: "main", saved: true, pushed: true, remote: null, message: "" },
    packaging: { status: "ready", packages: [{ id: "sdk", label: "SDK", packer: "npm", version: "1.2.0" }], diagnostics: [], problem: "" },
    targets: [], keys: { exists: true, unlocked: true, entries: [], recoveryKit: null }, checks: { status: "passed" }, destinations: [],
    accountKinds: [], accounts: [],
    ...overrides
  };
}

it("the recovery kit says it holds your publishing key, never all 1 of them, and none when there are none", async () => {
  const keys = (count) => ({ exists: true, unlocked: true, recoveryKit: null, entries: Array.from({ length: count }, (_, index) => ({ id: `account:k${index}` })) });
  for (const [count, words] of [[0, "The kit holds no publishing keys yet,"], [1, "The kit holds your publishing key,"], [3, "The kit holds all 3 of your publishing keys,"]]) {
    const view = mount(RecoveryKitDialog, { modelValue: true, state: publishingState({ keys: keys(count) }), call: vi.fn() });
    await settle();
    expect(view.text()).toContain(words);
    expect(view.text()).not.toMatch(/all [01] of/u);
  }
});

it("Release says why there is no package to version: the repository, Packaging's own problem, or no Packaging", async () => {
  const opened = async (state) => {
    const call = vi.fn(async () => ({ packages: [], notes: "" }));
    const view = mount(ReleaseDialog, { modelValue: false, state, call, dashboardContext: {} });
    view.props.modelValue = true;
    await settle();
    expect(call).toHaveBeenCalledWith("/release/suggestion", expect.anything());
    return view;
  };
  const unavailable = await opened(publishingState({ baseline: { supported: false, message: "This project has no Git repository yet." } }));
  expect(unavailable.text()).toContain("This project has no Git repository yet.");
  expect(unavailable.text()).not.toContain("No package has a version Vibe64 manages");

  const blocked = await opened(publishingState({ packaging: { status: "blocked", packages: [], diagnostics: ["Package `sdk` has no Packer line."], problem: "" } }));
  expect(blocked.text()).toContain("Packaging is not ready: Package `sdk` has no Packer line. Fix it and Save before releasing.");
  expect(blocked.text()).not.toContain("No package has a version Vibe64 manages");

  const missing = await opened(publishingState({ packaging: { status: "unconfigured", packages: [], diagnostics: [], problem: "" } }));
  expect(missing.text()).toContain("Add a Packaging section and Save it before releasing.");

  const none = await opened(publishingState());
  expect(none.text()).toContain("No package has a version Vibe64 manages. Release the saved commit as it is.");
});

it("Remove account asks first, naming the targets that publish with it, and removes nothing until confirmed", async () => {
  const call = vi.fn(async () => ({ ok: true }));
  const state = publishingState({
    accounts: [{ id: "npm-main", kind: "npm", label: "Main npm", address: "https://registry.npmjs.org/" }, { id: "spare", kind: "npm", label: "Spare npm" }],
    targets: [{ id: "sdk-npm", destination: "npm", package: "sdk", account: "npm-main" }, { id: "cli-npm", destination: "npm", package: "cli", account: "npm-main" }]
  });
  const view = mount(PublishingAccountsPanel, { state, call });
  await settle();
  view.button("Remove Main npm").props.onClick();
  await settle();
  expect(call).not.toHaveBeenCalled();
  expect(view.text()).toContain("Remove Main npm? Its token cannot be shown again. sdk-npm, cli-npm publish with it and will stop until you choose another account.");
  view.button("Keep it").props.onClick();
  await settle();
  expect(view.text()).not.toContain("Remove Main npm?");
  expect(call).not.toHaveBeenCalled();

  view.button("Remove Spare npm").props.onClick();
  await settle();
  expect(view.text()).toContain("Remove Spare npm? Its token cannot be shown again.");
  expect(view.text()).not.toContain("publish with it");
  view.button("Remove").props.onClick();
  await settle();
  expect(call).toHaveBeenCalledTimes(1);
  expect(call).toHaveBeenCalledWith("/accounts/spare", { method: "DELETE" });
  expect(view.text()).not.toContain("Remove Spare npm?");
});
