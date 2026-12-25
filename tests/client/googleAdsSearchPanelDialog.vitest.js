// The Google Ads confirmation dialog keeps its title and button words while it fades out.
import path from "node:path";
import * as Vue from "vue";
import { expect, it } from "vitest";
import { allNodes, compiledUi, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

it("keeps the confirmed action's title and button text after Cancel or Confirm closes the dialog", async () => {
  const validate = await import("@jskit-ai/connectors-catalog/shared/google-ads-search");
  const panel = compiledUi(path.resolve("src/components/studio/GoogleAdsSearchPanel.vue"), {
    vue: Vue,
    "@jskit-ai/http-web/client/components/SelectField": { default: { inheritAttrs: false, render: () => null } },
    "@jskit-ai/connectors-catalog/shared/google-ads-search": validate
  });
  const root = { children: [] };
  const view = Vue.h(panel, { modelValue: {}, integrationId: "google-ads" });
  const app = createTreeRenderer().createApp({ render: () => view });
  app.config.warnHandler = () => {};
  app.mount(root);
  try {
    const state = view.component.setupState;
    const card = () => allNodes(root).find((node) => node.tag === "v-card");
    const confirmButton = () => allNodes(root).find((node) => node.tag === "v-btn" && textOf(node).startsWith("Confirm"));
    expect(card().props.title).toBeUndefined();
    state.confirm = "pause";
    await Vue.nextTick();
    expect(card().props.title).toBe("Pause campaign?");
    expect(textOf(confirmButton())).toBe("Confirm pause");
    // Cancel (or Confirm) clears the action at once; the dialog is still fading out.
    state.confirm = "";
    await Vue.nextTick();
    expect(card().props.title).toBe("Pause campaign?");
    expect(textOf(confirmButton())).toBe("Confirm pause");
    expect(textOf(root)).toContain("Stop this campaign from serving");
    state.confirm = "launch";
    await Vue.nextTick();
    expect(card().props.title).toBe("Launch campaign and allow spending?");
  } finally { app.unmount(); }
});
