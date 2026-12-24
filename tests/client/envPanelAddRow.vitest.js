import { readFileSync } from "node:fs";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as Vue from "vue";
import { afterEach, expect, it, vi } from "vitest";

// What Development Env's add row does for the person, driven through the rendered row rather than read from source:
// the same fields, defaults, labels, validation, saved-value picker, errors and prefill links it had before the row
// moved into the shared RuntimeConfigAddForm (8 Dec 2026), and the header's Download .env beside Refresh. The panel
// renders without Vuetify, so each Vuetify element stays a plain node carrying its props, which a test reads and calls
// as the person's input would.
const mocks = vi.hoisted(() => ({ env: null, route: null, slug: null, session: null }));
// A child the add row doesn't need: its slots (its content and its header actions), in a plain node.
const stub = vi.hoisted(() => async (name) => {
  const { defineComponent, h } = await import("vue");
  return { default: defineComponent({ name, setup: (_props, { slots }) => () => h("div", null, [slots.default?.(), slots.actions?.()]) }) };
});
vi.mock("vue-router", () => ({ useRoute: () => mocks.route }));
vi.mock("@jskit-ai/shell-web/client/directives/vPending", () => ({ vPending: {} }));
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
  const { descriptor } = parse(readFileSync(filename, "utf8"), { filename });
  const { bindings } = compileScript(descriptor, { id: file });
  component.render = new Function("Vue", compile(descriptor.template.content, {
    bindingMetadata: bindings, mode: "function", prefixIdentifiers: true
  }).code)(Vue);
}

/** A renderer whose nodes are plain objects: an element keeps its tag, props and children. */
function treeRenderer() {
  const node = (fields) => ({ children: [], parent: null, props: {}, ...fields });
  return Vue.createRenderer({
    createComment: (text) => node({ comment: text }),
    createElement: (tag) => node({ tag }),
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

const all = (root) => [root, ...root.children.flatMap(all)];
const textOf = (element) => all(element).map((one) => one.text ?? "").join("").replace(/\s+/gu, " ").trim();
const byLabel = (root, tag, label) => all(root).find((one) => one.tag === tag && one.props.label === label);
const addButton = (root) => all(root).find((one) => one.tag === "v-btn" && /^(Add|Replace value|Adding…|Replacing…)$/u.test(textOf(one)));

let app;
afterEach(() => app?.unmount());

async function mountPanel({ records = [], query = {}, saveValues = vi.fn(async () => {}), saveBusy = false } = {}) {
  const pickers = [];
  const Picker = Vue.defineComponent({
    props: ["environment", "hasValue", "placement", "projectSlug", "secret", "variable"],
    emits: ["changed"],
    setup(props, { emit }) {
      pickers.push({ props, change: () => emit("changed") });
      return () => Vue.h("span", null, "Use from Saved values");
    }
  });
  mocks.route = Vue.reactive({ query });
  mocks.slug = Vue.ref("shop");
  mocks.session = Vue.ref("session-a");
  const reloadEnv = vi.fn(async () => {});
  const ref = (value) => Vue.ref(value);
  mocks.env = {
    downloadBusy: ref(false), downloadDotenv: vi.fn(), downloadError: ref(""), envConfigSourceLabel: ref(""),
    envInitialLoading: ref(false), envLoadError: ref(""), envUnavailable: ref(false), envUnavailableMessage: ref(""),
    expectedMissingRecords: ref([{ key: "STRIPE_KEY", secret: true }, { key: "MODE", secret: false }]), hideSecret: vi.fn(),
    missingRecords: ref([]), records: ref(records), refresh: vi.fn(), refreshBusy: ref(false), reloadEnv,
    revealedSecrets: ref({}), revealSecret: vi.fn(), saveBusy: ref(saveBusy), saveValues, secretRevealBusyKey: ref("")
  };
  const root = { children: [], parent: null, props: {}, tag: "root" };
  app = treeRenderer().createApp(EnvPanel);
  app.config.warnHandler = () => {};
  // The server-compiled setup records its module in the render's context.
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.provide(VIBE64_SAVED_ENV_VALUES_KEY, { label: "Saved values", component: Picker });
  app.mount(root);
  await Vue.nextTick();
  const type = async (label, value) => {
    byLabel(root, "v-text-field", label).props["onUpdate:modelValue"](value);
    await Vue.nextTick();
  };
  const tickSecret = async (value) => {
    byLabel(root, "v-checkbox", "Secret").props["onUpdate:modelValue"](value);
    await Vue.nextTick();
  };
  const add = async () => {
    await addButton(root).props.onClick();
    await Vue.nextTick();
  };
  return { add, pickers, reloadEnv, root, saveValues, tickSecret, type };
}

it("offers Key, Value, Secret ticked by default and Add, with the value hidden while Secret is ticked", async () => {
  const { root, tickSecret } = await mountPanel();
  expect(byLabel(root, "v-text-field", "Key").props).toMatchObject({ autocomplete: "off", modelValue: "", name: "env-key" });
  expect(byLabel(root, "v-text-field", "Value").props).toMatchObject({ autocomplete: "new-password", type: "password" });
  expect(byLabel(root, "v-checkbox", "Secret").props.modelValue).toBe(true);
  expect(textOf(addButton(root))).toBe("Add");
  expect(addButton(root).props.disabled).toBe(true);

  await tickSecret(false);
  expect(byLabel(root, "v-text-field", "Value").props).toMatchObject({ autocomplete: "off", type: "text" });
});

it("saves the trimmed key with its value less one final line ending, then empties the row with Secret ticked again", async () => {
  const { add, root, saveValues, tickSecret, type } = await mountPanel();
  await type("Key", "  API_TOKEN ");
  await type("Value", "abc\n");
  await tickSecret(false);
  expect(addButton(root).props.disabled).toBe(false);
  await add();

  expect(saveValues).toHaveBeenCalledTimes(1);
  expect(saveValues).toHaveBeenCalledWith({ API_TOKEN: { secret: false, value: "abc" } });
  expect(byLabel(root, "v-text-field", "Key").props.modelValue).toBe("");
  expect(byLabel(root, "v-text-field", "Value").props.modelValue).toBe("");
  expect(byLabel(root, "v-checkbox", "Secret").props.modelValue).toBe(true);
});

it("saves nothing for a blank key", async () => {
  const { add, saveValues, type } = await mountPanel();
  await type("Key", "   ");
  await add();
  expect(saveValues).not.toHaveBeenCalled();
});

it("says Replace value and why when the key already has a value", async () => {
  const { root, type } = await mountPanel({ records: [{ key: "API_TOKEN", valuePresent: true }] });
  await type("Key", "API_TOKEN ");
  expect(textOf(addButton(root))).toBe("Replace value");
  expect(textOf(root)).toContain("API_TOKEN already has a value. Saving replaces this value in development; other Env values stay unchanged.");
});

it("keeps the row and shows why when the save fails, and clears the reason when the project or session changes", async () => {
  const saveValues = vi.fn(async () => { throw new Error("API_TOKEN is reserved."); });
  const { add, root, type } = await mountPanel({ saveValues });
  await type("Key", "API_TOKEN");
  await type("Value", "abc");
  await add();
  const alert = all(root).find((one) => one.props.role === "alert");
  expect(textOf(alert)).toBe("API_TOKEN is reserved.");
  expect(byLabel(root, "v-text-field", "Key").props.modelValue).toBe("API_TOKEN");
  expect(byLabel(root, "v-text-field", "Value").props.modelValue).toBe("abc");

  mocks.session.value = "session-b";
  await Vue.nextTick();
  await Vue.nextTick();
  expect(all(root).some((one) => one.props.role === "alert")).toBe(false);
});

it("names the save that failed when its error has no message", async () => {
  const saveValues = vi.fn(async () => { throw {}; });
  const { add, root, type } = await mountPanel({ saveValues });
  await type("Key", "API_TOKEN");
  await add();
  expect(textOf(all(root).find((one) => one.props.role === "alert"))).toBe("API_TOKEN could not be saved.");
});

it("cannot add while another save runs", async () => {
  const { root, type } = await mountPanel({ saveBusy: true });
  await type("Key", "API_TOKEN");
  expect(addButton(root).props.disabled).toBe(true);
});

it("offers the host's saved values after Add for the trimmed key, and empties the row when one is linked", async () => {
  const { pickers, reloadEnv, root, type } = await mountPanel({ records: [{ key: "STRIPE_KEY", valuePresent: true }] });
  await type("Key", " STRIPE_KEY ");
  const row = addButton(root).parent;
  expect(textOf(row).indexOf("Use from Saved values")).toBeGreaterThan(textOf(row).indexOf("Replace value"));
  expect({ ...pickers.at(-1).props }).toEqual({
    environment: "development", hasValue: true, placement: "env-add", projectSlug: "shop", secret: true, variable: "STRIPE_KEY"
  });

  await pickers.at(-1).change();
  await Vue.nextTick();
  expect(reloadEnv).toHaveBeenCalledTimes(1);
  expect(byLabel(root, "v-text-field", "Key").props.modelValue).toBe("");
});

it("fills the row from an expected value, with its own Secret", async () => {
  const { root } = await mountPanel();
  const expected = (key) => all(root).find((one) => one.tag === "v-btn" && textOf(one) === key);
  expected("MODE").props.onClick();
  await Vue.nextTick();
  expect(byLabel(root, "v-text-field", "Key").props.modelValue).toBe("MODE");
  expect(byLabel(root, "v-checkbox", "Secret").props.modelValue).toBe(false);
  expected("STRIPE_KEY").props.onClick();
  await Vue.nextTick();
  expect(byLabel(root, "v-checkbox", "Secret").props.modelValue).toBe(true);
});

it("offers one tonal Download .env just before Refresh, says Downloading .env… while it runs, and shows its error inline", async () => {
  const { root } = await mountPanel();
  const button = (text) => all(root).find((one) => one.tag === "v-btn" && textOf(one) === text);
  const download = button("Download .env");
  expect(download.props).toMatchObject({ disabled: false, prependIcon: "$download", variant: "tonal" });
  const headerButtons = download.parent.children.filter((one) => one.tag === "v-btn");
  expect(headerButtons.map(textOf)).toEqual(["Download .env", "Refresh"]);
  expect(all(root).some((one) => one.tag === "v-alert" && one.props.type === "error")).toBe(false);

  download.props.onClick();
  expect(mocks.env.downloadDotenv).toHaveBeenCalledTimes(1);
  mocks.env.downloadBusy.value = true;
  mocks.env.downloadError.value = "Only the workspace owner can perform this operation.";
  await Vue.nextTick();
  expect(button("Downloading .env…")).toBeTruthy();
  const alert = all(root).find((one) => one.tag === "v-alert" && one.props.type === "error");
  expect(textOf(alert)).toBe("Only the workspace owner can perform this operation.");
});

it("prefills from a link: a plain value as given, a secret by name alone, and nothing for a bad name", async () => {
  const plain = await mountPanel({ query: { prefillKey: "CALLBACK_URL", prefillValue: "https://shop.example/cb" } });
  expect(byLabel(plain.root, "v-text-field", "Key").props.modelValue).toBe("CALLBACK_URL");
  expect(byLabel(plain.root, "v-text-field", "Value").props.modelValue).toBe("https://shop.example/cb");
  expect(byLabel(plain.root, "v-checkbox", "Secret").props.modelValue).toBe(false);
  app.unmount();

  const secret = await mountPanel({ query: { prefillKey: "API_TOKEN", prefillSecret: "true", prefillValue: "leaked" } });
  expect(byLabel(secret.root, "v-text-field", "Key").props.modelValue).toBe("API_TOKEN");
  expect(byLabel(secret.root, "v-text-field", "Value").props.modelValue).toBe("");
  expect(byLabel(secret.root, "v-checkbox", "Secret").props.modelValue).toBe(true);
  app.unmount();

  const bad = await mountPanel({ query: { prefillKey: "lower-case", prefillValue: "x" } });
  expect(byLabel(bad.root, "v-text-field", "Key").props.modelValue).toBe("");
});
