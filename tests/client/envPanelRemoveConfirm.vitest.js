import * as Vue from "vue";
import { afterEach, expect, it, vi } from "vitest";
import { allNodes, compileClientRender, createTreeRenderer } from "./helpers/compiledComponent.js";

// What Development Env's Remove confirmation does for the person, driven through the rendered panel rather than read
// from source: removing asks first, the dialog's Remove says Removing… and is pending while the save runs, Cancel waits,
// a refusal stays in the dialog, and only a value the person may edit can be removed at all. The panel renders without
// Vuetify, so each Vuetify element stays a plain node carrying its props, which a test reads and calls as the person's
// input would.
const mocks = vi.hoisted(() => ({ env: null, route: null, slug: null, session: null }));
// A child the panel does not need here: its slots, in a plain node that keeps the listeners it was given.
const stub = vi.hoisted(() => async (name) => {
  const { defineComponent, h } = await import("vue");
  return { default: defineComponent({ name, setup: (_props, { slots }) => () => h("div", null, [slots.default?.(), slots.actions?.()]) }) };
});
vi.mock("vue-router", () => ({ useRoute: () => mocks.route }));
// v-pending keeps what it was given on the node, so a test sees whether the button is pending.
vi.mock("@jskit-ai/shell-web/client/directives/vPending", () => ({
  vPending: {
    mounted(element, binding) { element.pending = binding.value; },
    updated(element, binding) { element.pending = binding.value; }
  }
}));
vi.mock("@/composables/useVibe64ProjectEnv.js", async (importOriginal) => ({
  ...await importOriginal(),
  useVibe64ProjectEnv: () => mocks.env
}));
vi.mock("@/composables/useVibe64ProjectScope.js", () => ({ useVibe64ProjectSlug: () => mocks.slug }));
vi.mock("@/composables/useVibe64SessionSelection.js", () => ({ useVibe64SessionSelection: () => ({ selectedId: mocks.session }) }));
vi.mock("@/lib/browser.js", () => ({ reloadPage: () => {} }));
vi.mock("@/components/common/Vibe64AsyncModuleState.vue", () => stub("AsyncModuleState"));
vi.mock("@/components/studio/Vibe64DashboardPageHeader.vue", () => stub("PageHeader"));
vi.mock("@/components/studio/RuntimeConfigRecordsView.vue", () => stub("RecordsView"));

import EnvPanel from "../../src/components/studio/EnvPanel.vue";
import RuntimeConfigAddForm from "../../src/components/studio/RuntimeConfigAddForm.vue";
import { VIBE64_SAVED_ENV_VALUES_KEY } from "../../src/lib/vibe64SavedEnvValues.js";

// Vitest compiles components for server rendering; each gets the client render function its template compiles to.
for (const [component, file] of [[EnvPanel, "EnvPanel.vue"], [RuntimeConfigAddForm, "RuntimeConfigAddForm.vue"]]) {
  const filename = new URL(`../../src/components/studio/${file}`, import.meta.url).pathname;
  compileClientRender(component, filename, file);
}

const textOf = (element) => allNodes(element).map((one) => one.text ?? "").join("").replace(/\s+/gu, " ").trim();

let app;
afterEach(() => app?.unmount());

async function mountPanel({ saveValues = vi.fn(async () => {}) } = {}) {
  mocks.route = Vue.reactive({ query: {} });
  mocks.slug = Vue.ref("shop");
  mocks.session = Vue.ref("session-a");
  const saveBusy = Vue.ref(false);
  const ref = (value) => Vue.ref(value);
  mocks.env = {
    downloadBusy: ref(false), downloadDotenv: vi.fn(), downloadError: ref(""), envConfigSourceLabel: ref(""),
    envInitialLoading: ref(false), envLoadError: ref(""), envUnavailable: ref(false), envUnavailableMessage: ref(""),
    expectedMissingRecords: ref([]), hideSecret: vi.fn(), missingRecords: ref([]), records: ref([]), refresh: vi.fn(),
    refreshBusy: ref(false), reloadEnv: vi.fn(async () => {}), revealedSecrets: ref({}), revealSecret: vi.fn(),
    saveBusy, saveValues, secretRevealBusyKey: ref("")
  };
  const root = { children: [], parent: null, props: {}, tag: "root" };
  app = createTreeRenderer({ camelizeProps: true }).createApp(EnvPanel);
  // The only warning this render may raise is Vue's "Failed to resolve component" for the Vuetify elements it leaves plain.
  app.config.warnHandler = (message) => {
    if (!/Failed to resolve component: v-/u.test(message)) throw new Error(`Unexpected Vue warning: ${message}`);
  };
  // The server-compiled setup records its module in the render's context.
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.provide(VIBE64_SAVED_ENV_VALUES_KEY, { label: "Saved values", component: Vue.defineComponent({ render: () => null }) });
  app.mount(root);
  await Vue.nextTick();
  const dialog = () => allNodes(root).find((one) => one.tag === "v-dialog");
  const button = (label) => allNodes(root).find((one) => one.tag === "v-btn" && textOf(one) === label);
  const records = () => allNodes(root).find((one) => one.tag === "div" && typeof one.props.onRemoveRecord === "function");
  const requestRemoval = async (record) => {
    records().props.onRemoveRecord(record);
    await Vue.nextTick();
  };
  return { button, dialog, requestRemoval, root, saveBusy, saveValues };
}

it("asks before removing a user-owned value, and sends the removal only when the person confirms", async () => {
  const { button, dialog, requestRemoval, saveValues } = await mountPanel();
  expect(dialog().props.modelValue).toBe(false);

  await requestRemoval({ editable: true, key: "API_TOKEN" });
  expect(dialog().props.modelValue).toBe(true);
  expect(textOf(dialog())).toContain("Remove Env value?");
  expect(textOf(dialog())).toContain("API_TOKEN will no longer be supplied");
  expect(saveValues).not.toHaveBeenCalled();

  await button("Remove").props.onClick();
  await Vue.nextTick();
  expect(saveValues).toHaveBeenCalledTimes(1);
  expect(saveValues).toHaveBeenCalledWith({ API_TOKEN: { remove: true } });
  expect(dialog().props.modelValue).toBe(false);
});

it("cancels without sending anything", async () => {
  const { button, dialog, requestRemoval, saveValues } = await mountPanel();
  await requestRemoval({ editable: true, key: "API_TOKEN" });
  button("Cancel").props.onClick();
  await Vue.nextTick();
  expect(dialog().props.modelValue).toBe(false);
  expect(saveValues).not.toHaveBeenCalled();
});

it("does not offer to remove a value the person may not edit", async () => {
  const { dialog, requestRemoval, saveValues } = await mountPanel();
  await requestRemoval({ editable: false, key: "PATH" });
  expect(dialog().props.modelValue).toBe(false);
  expect(saveValues).not.toHaveBeenCalled();
});

it("says Removing… on a pending Remove while the save runs, and Cancel waits and cannot close the dialog", async () => {
  const { button, dialog, requestRemoval, saveBusy } = await mountPanel();
  await requestRemoval({ editable: true, key: "API_TOKEN" });
  expect(button("Remove").pending).toBe(false);
  expect(button("Cancel").props.disabled).toBe(false);

  saveBusy.value = true;
  await Vue.nextTick();
  expect(button("Removing…").pending).toBe(true);
  expect(button("Removing…").props.loading).toBeUndefined();
  expect(button("Cancel").props.disabled).toBe(true);
  button("Cancel").props.onClick();
  dialog().props["onUpdate:modelValue"](false);
  await Vue.nextTick();
  expect(dialog().props.modelValue).toBe(true);
});

it("keeps the dialog open and says why when the removal is refused", async () => {
  const saveValues = vi.fn(async () => { throw new Error("API_TOKEN is in use."); });
  const { button, dialog, requestRemoval } = await mountPanel({ saveValues });
  await requestRemoval({ editable: true, key: "API_TOKEN" });
  await button("Remove").props.onClick();
  await Vue.nextTick();
  expect(dialog().props.modelValue).toBe(true);
  expect(textOf(dialog())).toContain("API_TOKEN is in use.");
});
