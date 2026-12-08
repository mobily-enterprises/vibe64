import { createRenderer, createSSRApp, h, ssrContextKey } from "vue";
import { renderToString } from "vue/server-renderer";
import { createVuetify } from "vuetify";
import { afterEach, expect, it, vi } from "vitest";

// v-pending acts on the DOM after mount; here it shows its binding in the rendered button, so a test can read it.
vi.mock("@jskit-ai/shell-web/client/directives/vPending", () => ({
  vPending: { getSSRProps: (binding) => ({ "data-pending": String(Boolean(binding.value)) }) }
}));
import RuntimeConfigAddForm from "../../src/components/studio/RuntimeConfigAddForm.vue";

// The add row shared by every runtime config editor: Key, Value, Secret (ticked by default), Add, and the host's
// extras after Add.
async function render(props = {}, slot) {
  const app = createSSRApp({ render: () => h(RuntimeConfigAddForm, props, slot ? { default: slot } : undefined) });
  app.use(createVuetify());
  return renderToString(app);
}
const secretBox = (html) => html.match(/<input[^>]*type="checkbox"[^>]*>/u)[0];
const addButton = (html) => html.match(/<button[^>]*>(?:(?!<\/button>)[\s\S])*<\/button>/u)[0];

let app;
afterEach(() => app?.unmount());
function mount(props = {}) {
  const added = [];
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({ ...RuntimeConfigAddForm, render: () => null }, { ...props, onAdd: (entry) => added.push(entry) });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  return { added, state: app._instance.setupState };
}

it("labels Key, Value and Secret, ticks Secret by default and hides the value", async () => {
  const html = await render();
  expect(html).toMatch(/>\s*Key\s*</u);
  expect(html).toMatch(/>\s*Value\s*</u);
  expect(html).toMatch(/>\s*Secret\s*</u);
  expect(secretBox(html)).toMatch(/\schecked\b/u);
  expect(html).toMatch(/<input[^>]*type="password"/u);
  expect(addButton(html)).toMatch(/>\s*Add\s*</u);

  const shown = await render({ modelValue: { key: "", value: "", secret: false } });
  expect(secretBox(shown)).not.toMatch(/\schecked\b/u);
  expect(shown).not.toMatch(/<input[^>]*type="password"/u);
});

it("emits add with the trimmed key, the value and Secret, and nothing without a key", () => {
  const { added, state } = mount({ modelValue: { key: "  API_TOKEN ", value: "abc", secret: true } });
  state.submit();
  expect(added).toEqual([{ key: "API_TOKEN", value: "abc", secret: true }]);

  const plain = mount({ modelValue: { key: "MODE", value: "fast", secret: false } });
  plain.state.submit();
  expect(plain.added).toEqual([{ key: "MODE", value: "fast", secret: false }]);

  const blank = mount({ modelValue: { key: "   ", value: "x", secret: true } });
  blank.state.submit();
  expect(blank.added).toEqual([]);
});

it("is disabled without a key or while another save runs, and pending with its own label while it saves", async () => {
  expect(addButton(await render())).toMatch(/disabled/u);
  const entry = { key: "API_TOKEN", value: "abc", secret: true };
  const ready = addButton(await render({ modelValue: entry }));
  expect(ready).not.toMatch(/disabled/u);
  expect(ready).toContain('data-pending="false"');
  expect(addButton(await render({ modelValue: entry, disabled: true }))).toMatch(/disabled/u);

  const saving = addButton(await render({ modelValue: entry, busy: true }));
  expect(saving).toContain('data-pending="true"');
  expect(saving).not.toMatch(/disabled/u);
  expect(saving).toMatch(/>\s*Adding…\s*</u);
  expect(addButton(await render({ modelValue: entry, replacing: true }))).toMatch(/>\s*Replace value\s*</u);
  expect(addButton(await render({ modelValue: entry, replacing: true, busy: true }))).toMatch(/>\s*Replacing…\s*</u);

  const { added, state } = mount({ modelValue: entry, busy: true });
  state.submit();
  expect(added).toEqual([]);
});

it("renders the host's extras after Add and the last error as an alert", async () => {
  const html = await render({ error: "API_TOKEN could not be saved." }, () => h("span", { class: "host-extra" }, "Use from Keys"));
  expect(html.indexOf("host-extra")).toBeGreaterThan(html.indexOf("Add"));
  expect(html).toMatch(/role="alert"[^>]*>\s*API_TOKEN could not be saved\.\s*</u);
});
