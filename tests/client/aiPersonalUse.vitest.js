import * as Vue from "vue";
import { afterEach, expect, it } from "vitest";
import { allNodes, compileClientRender, createTreeRenderer } from "./helpers/compiledComponent.js";
import AiPersonalUse, { personalUsePlan } from "../../packages/vibe64-accounts/src/client/studio/AiPersonalUse.vue";

// Vitest compiles components for server rendering; the component gets the client render function its template compiles
// to, and renders without Vuetify, so each Vuetify element stays a plain node carrying its props and its slot content.
compileClientRender(AiPersonalUse, new URL("../../packages/vibe64-accounts/src/client/studio/AiPersonalUse.vue", import.meta.url).pathname,
  "AiPersonalUse.vue");

const textOf = (element) => allNodes(element).map((one) => one.text ?? "").join("").replace(/\s+/gu, " ").trim();

let app;
function mount(props) {
  const root = { children: [], parent: null, props: {}, tag: "root" };
  app = createTreeRenderer({ camelizeProps: true }).createApp(AiPersonalUse, props);
  // v-chip, v-icon, v-dialog and the rest are Vuetify's, which this renderer leaves as plain nodes: the only warning a
  // render here may raise is Vue's "Failed to resolve component" for them.
  app.config.warnHandler = (message) => {
    if (!/Failed to resolve component: v-/u.test(message)) throw new Error(`Unexpected Vue warning: ${message}`);
  };
  // The server-compiled setup records its module in the render's context.
  app.provide(Vue.ssrContextKey, { modules: new Set() });
  app.mount(root);
  const withTag = (tag) => allNodes(root).find((one) => one.tag === tag);
  return {
    dialog: () => withTag("v-dialog"),
    link: () => allNodes(root).find((one) => one.tag === "button" && textOf(one) === "What does this mean?"),
    gotIt: () => allNodes(root).find((one) => one.tag === "v-btn" && textOf(one) === "Got it")
  };
}
afterEach(() => { app?.unmount(); });

it("names the provider whose terms make each personal plan personal", () => {
  expect(personalUsePlan("anthropic")).toEqual({ provider: "Anthropic", plan: "Claude subscription (Pro or Max)" });
  expect(personalUsePlan("openai")).toEqual({ provider: "OpenAI", plan: "ChatGPT subscription" });
  expect(personalUsePlan("zai-coding-plan")).toEqual({ provider: "Z.AI", plan: "GLM Coding Plan" });
  expect(personalUsePlan("unknown")).toEqual({ provider: "the provider", plan: "plan" });
});

it("opens its explanation for the given provider, and closes it again", async () => {
  const page = mount({ providerId: "zai-coding-plan" });
  expect(page.dialog().props.modelValue).toBe(false);
  expect(textOf(page.dialog())).toContain("This GLM Coding Plan is a personal plan. Under Z.AI's terms only the person who subscribed may use it");
  page.link().props.onClick({ stopPropagation() {} });
  await Vue.nextTick();
  expect(page.dialog().props.modelValue).toBe(true);
  page.gotIt().props.onClick();
  await Vue.nextTick();
  expect(page.dialog().props.modelValue).toBe(false);
});

it("leaves no link or dialog on the badge, which only marks the plan", () => {
  const page = mount({ providerId: "openai", variant: "badge" });
  expect(page.link()).toBeUndefined();
  expect(page.dialog()).toBeUndefined();
});
