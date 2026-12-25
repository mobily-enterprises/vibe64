// The local /app resolver tells a person what went wrong in words when it cannot reach the server, is not answered, or
// lands somewhere that is not a project, instead of a browser's own text or a wrong "no started project".
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as Vue from "vue";
import { idleLearning } from "./helpers/learningHostParts.js";
import { allNodes, compiledUi, createTreeRenderer } from "./helpers/compiledComponent.js";

const uiWidget = { setup: (_props, { attrs, slots }) => () => Vue.h("div", attrs, slots.default?.()) };

async function resolveApp(fetchAnswer) {
  const replace = vi.fn(async () => {});
  const fetch = vi.fn(fetchAnswer);
  vi.stubGlobal("fetch", fetch);
  const stub = (name) => ({ props: ["title", "error"], setup: (props, { slots }) => () => Vue.h("div", { "data-stub": name, ...props },
    [slots.default?.(), slots["top-right"]?.(), slots.actions?.()]) });
  const page = compiledUi(path.resolve("src/pages/app/index.vue"), {
    vue: Vue, "vue-router": { useRouter: () => ({ replace }) },
    "@/components/StudioAppShellLayout.vue": { default: stub("shell") },
    "@/components/studio/StudioErrorNotice.vue": { default: stub("error") },
    "@/components/studio/Vibe64AuthSettingsButton.vue": { default: stub("account-settings") },
    "@/composables/useVibe64Learning.js": { useVibe64Learning: () => idleLearning() }
  });
  const root = { children: [] };
  const app = createTreeRenderer().createApp({ render: () => Vue.h(page) });
  for (const tag of ["v-btn", "v-skeleton-loader"]) app.component(tag, uiWidget);
  app.mount(root);
  for (let index = 0; index < 4; index += 1) { await Promise.resolve(); await Vue.nextTick(); }
  const notice = allNodes(root).find((node) => node.props?.["data-stub"] === "error");
  return { app, replace, error: notice?.props.error };
}

describe("local /app resolver failures", () => {
  it("says it could not reach Vibe64 when the connection fails, not the browser's own text", async () => {
    const view = await resolveApp(async () => { throw new TypeError("Failed to fetch"); });
    try {
      expect(view.error).toBe("Could not reach Vibe64. Check your connection and try again.");
      expect(view.replace).not.toHaveBeenCalled();
    } finally { view.app.unmount(); vi.unstubAllGlobals(); }
  });

  it("does not claim there is no project when the server did not answer", async () => {
    const view = await resolveApp(async () => ({ ok: false, status: 503, url: "http://127.0.0.1:4531/app" }));
    try {
      expect(view.error).toBe("Vibe64 did not answer. It may be restarting: try again in a moment.");
      expect(view.error).not.toContain("no started project");
    } finally { view.app.unmount(); vi.unstubAllGlobals(); }
  });

  it("does not claim there is no project when the answer is another page, such as a sign-in", async () => {
    const view = await resolveApp(async () => ({ ok: true, status: 200, url: "http://127.0.0.1:4531/sign-in" }));
    try {
      expect(view.error).toBe("Vibe64 could not open your project. Reload the page and sign in again if asked.");
      expect(view.error).not.toContain("no started project");
      expect(view.replace).not.toHaveBeenCalled();
    } finally { view.app.unmount(); vi.unstubAllGlobals(); }
  });
});
