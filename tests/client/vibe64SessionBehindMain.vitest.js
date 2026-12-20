// A session saving to another branch says, in its tab's details, how many commits of the project's branch it lacks,
// with Bring in main (vibe64SessionRepositoryWorkState.js, Vibe64SessionToolbar.vue). 20 Dec 2026: a session on
// another branch never said that main had moved on.
import fs from "node:fs";
import path from "node:path";
import { compile } from "@vue/compiler-dom";
import { compileScript, parse } from "@vue/compiler-sfc";
import * as VueRuntime from "vue";
import { createRenderer, createSSRApp, defineComponent, h } from "vue";
import { renderToString } from "@vue/server-renderer";
import { describe, expect, it, vi } from "vitest";

vi.mock("vuetify/components/VBtn", () => ({ VBtn: passthroughComponent("button") }));
vi.mock("vuetify/components/VIcon", () => ({ VIcon: passthroughComponent("span") }));
vi.mock("vuetify/components/VChip", () => ({ VChip: passthroughComponent("button") }));
vi.mock("vuetify/components/VProgressCircular", () => ({ VProgressCircular: passthroughComponent("span") }));
vi.mock("vuetify/components/VTooltip", () => ({ VTooltip: passthroughComponent("aside") }));
vi.mock("@/components/studio/vibe64-session/Vibe64AssistantSessionDialog.vue", () => ({
  default: defineComponent({ setup: () => () => null })
}));

import Vibe64SessionToolbar from "../../src/components/studio/vibe64-session/Vibe64SessionToolbar.vue";
import { createVibe64SessionTooltipState, VIBE64_SESSION_TOOLTIP_KEY } from "../../src/lib/vibe64SessionTooltip.js";
import { sessionRepositoryWorkState } from "../../src/lib/vibe64SessionRepositoryWorkState.js";

const toolbarPath = path.resolve("src/components/studio/vibe64-session/Vibe64SessionToolbar.vue");
const { descriptor } = parse(fs.readFileSync(toolbarPath, "utf8"), { filename: toolbarPath });
const script = compileScript(descriptor, { id: "vibe64-session-behind-main-test" });
const render = new Function("Vue", compile(descriptor.template.content, {
  bindingMetadata: script.bindings,
  mode: "function",
  prefixIdentifiers: true
}).code)(VueRuntime);

function passthroughComponent(element) {
  return defineComponent({
    inheritAttrs: false,
    setup(_props, { attrs, slots }) {
      return () => h(element, attrs, slots.default?.());
    }
  });
}

const behindSession = (mainBehind) => ({
  sessionId: "s1",
  label: "Tony's session",
  status: "ready",
  repositoryWorkState: sessionRepositoryWorkState({ unsaved: false, ...(mainBehind ? { mainBehind } : {}) })
});
const toolbarProps = (session, bringInBranch) => ({
  selectedSessionId: session.sessionId,
  archive: { command: { isRunning: false } },
  bringInBranch,
  toolbar: { canCreateSession: true, createSession: vi.fn(), createSessionRunning: false, createSessionTitle: "", sessionsApiPath: "", sessions: [session] }
});

describe("A session behind the project's branch", () => {
  it("keeps the count its work answer gives in every state, and none at zero", () => {
    expect(sessionRepositoryWorkState({ unsaved: false, mainBehind: { branch: "main", behind: 3 } }).mainBehind)
      .toEqual({ branch: "main", behind: 3 });
    expect(sessionRepositoryWorkState({ unsaved: true, changedFiles: [{ path: "a" }], mainBehind: { branch: "main", behind: 1 } }).mainBehind)
      .toEqual({ branch: "main", behind: 1 });
    expect(sessionRepositoryWorkState({ unsaved: false, mainBehind: { branch: "main", behind: 0 } })).not.toHaveProperty("mainBehind");
  });

  it("says so in the tab's details with Bring in main, which asks for main", async () => {
    const bringInBranch = vi.fn();
    const session = behindSession({ branch: "main", behind: 3 });
    const app = createSSRApp({ ...Vibe64SessionToolbar, render }, toolbarProps(session, bringInBranch));
    app.provide(VIBE64_SESSION_TOOLTIP_KEY, createVibe64SessionTooltipState());
    const html = await renderToString(app);
    expect(html).toMatch(/<dt[^>]*>Project branch<\/dt><dd[^>]*>3 commits behind main<\/dd>/u);
    expect(html).toContain("Bring in main");

    const renderer = createRenderer({ createComment: (text) => ({ text }), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
    const mounted = renderer.createApp({ render: () => h({ ...Vibe64SessionToolbar, render: () => null }, toolbarProps(session, bringInBranch)) });
    mounted.provide(VIBE64_SESSION_TOOLTIP_KEY, createVibe64SessionTooltipState());
    mounted.provide(VueRuntime.ssrContextKey, { modules: new Set() });
    mounted.mount({});
    mounted._instance.subTree.component.setupState.bringInMain(session);
    expect(bringInBranch).toHaveBeenCalledWith("main");
    mounted.unmount();
  });

  it("says nothing of it for a session level with the project's branch, or with nothing to bring it in", async () => {
    for (const [session, bringInBranch] of [[behindSession(null), vi.fn()], [behindSession({ branch: "main", behind: 2 }), null]]) {
      const app = createSSRApp({ ...Vibe64SessionToolbar, render }, toolbarProps(session, bringInBranch));
      app.provide(VIBE64_SESSION_TOOLTIP_KEY, createVibe64SessionTooltipState());
      const html = await renderToString(app);
      expect(html).not.toContain("Bring in main");
      expect(html.includes("2 commits behind main")).toBe(Boolean(session.repositoryWorkState.mainBehind));
    }
  });
});
