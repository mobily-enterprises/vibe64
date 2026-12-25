// The Preview options dialog while a run is starting: every field and button is disabled, and the Run button says it is
// working (its `loading` state), so a person who pressed it sees why the dialog stopped answering.
import { ref } from "vue";
import { describe, expect, it, vi } from "vitest";
// Vuetify's components are imported by name from their own modules: each is replaced with a plain stand-in.
vi.mock("vuetify/components/VDialog", async () => {
  const { defineComponent, h } = await import("vue");
  return { VDialog: defineComponent({ render() { return h("div", { class: "dialog" }, this.$slots.default?.()); } }) };
});
vi.mock("vuetify/components/VCard", async () => {
  const { defineComponent, h } = await import("vue");
  const part = (tag) => defineComponent({ render() { return h(tag, {}, this.$slots.default?.()); } });
  return { VCard: part("section"), VCardActions: part("footer"), VCardSubtitle: part("h3"), VCardText: part("div"), VCardTitle: part("h2") };
});
vi.mock("vuetify/components/VBtn", async () => ({ VBtn: (await import("./helpers/plainVuetifyStubs.js")).stubs.VBtn }));
vi.mock("vuetify/components/VAlert", async () => ({ VAlert: (await import("./helpers/plainVuetifyStubs.js")).stubs.VAlert }));
vi.mock("vuetify/components/VTextField", async () => {
  const { defineComponent, h } = await import("vue");
  return { VTextField: defineComponent({ inheritAttrs: true, render() { return h("input", {}); } }) };
});
vi.mock("vuetify/components/VCheckbox", async () => {
  const { defineComponent, h } = await import("vue");
  return { VCheckbox: defineComponent({ inheritAttrs: true, render() { return h("input", { type: "checkbox" }); } }) };
});
vi.mock("vuetify/components/VGrid", async () => {
  const { defineComponent, h } = await import("vue");
  return { VSpacer: defineComponent({ render() { return h("span"); } }) };
});

import OptionsDialog from "../../src/components/studio/Vibe64OutputOptionsDialog.vue";
import { renderToHtml } from "./helpers/plainVuetifyStubs.js";

function render(operationBusy) {
  const surface = {
    operationBusy: ref(operationBusy),
    outputOptionsAction: ref("Run"),
    outputOptionsError: ref(""),
    outputOptionsErrors: ref({}),
    outputOptionsRemember: ref(false),
    outputOptionsSelection: ref({ label: "App", parameters: [] }),
    outputOptionsValues: ref({}),
    outputOptionsVisible: ref(true),
    resetOutputOptions() {},
    submitOutputOptions() {}
  };
  return renderToHtml(OptionsDialog, { surface });
}

const buttonOf = (html, label) => new RegExp(`<button([^>]*)>\\s*${label}\\s*</button>`, "u").exec(html)?.[1] ?? "";

describe("the Preview options dialog", () => {
  it("shows its Run button working, and everything disabled, while the start is under way", async () => {
    const html = await render(true);
    expect(buttonOf(html, "Run")).toContain('loading="true"');
    expect(buttonOf(html, "Run")).toContain("disabled");
    expect(buttonOf(html, "Cancel")).toContain("disabled");
  });

  it("shows a plain, enabled Run button otherwise", async () => {
    const html = await render(false);
    expect(buttonOf(html, "Run")).not.toContain('loading="true"');
    expect(buttonOf(html, "Run")).not.toContain("disabled");
  });
});
