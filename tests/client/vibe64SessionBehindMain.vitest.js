// A session saving to another branch says, in its tab's details, how many commits of the project's branch it lacks,
// with Bring in main (vibe64SessionRepositoryWorkState.js, Vibe64SessionToolbar.vue). 20 Dec 2026: a session on
// another branch never said that main had moved on.
import path from "node:path";
import * as VueRuntime from "vue";
import { createSSRApp, defineComponent, h } from "vue";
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
import { allNodes, compileClientRender, createTreeRenderer, textOf } from "./helpers/compiledComponent.js";

compileClientRender(Vibe64SessionToolbar, path.resolve("src/components/studio/vibe64-session/Vibe64SessionToolbar.vue"),
  "vibe64-session-behind-main-test");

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
    const app = createSSRApp(Vibe64SessionToolbar, toolbarProps(session, bringInBranch));
    app.provide(VIBE64_SESSION_TOOLTIP_KEY, createVibe64SessionTooltipState());
    const html = await renderToString(app);
    expect(html).toMatch(/<dt[^>]*>Project branch<\/dt><dd[^>]*>3 commits behind main<\/dd>/u);
    expect(html).toContain("Bring in main");

    // The rendered Bring in main button is the one pressed, and pressing it does not also press the tab around it.
    const mounted = createTreeRenderer().createApp(Vibe64SessionToolbar, { ...toolbarProps(session, bringInBranch), createVisible: false });
    mounted.provide(VIBE64_SESSION_TOOLTIP_KEY, createVibe64SessionTooltipState());
    mounted.provide(VueRuntime.ssrContextKey, { modules: new Set() });
    mounted.component("VBtn", passthroughComponent("button"));
    mounted.component("VChip", passthroughComponent("button"));
    mounted.component("VIcon", passthroughComponent("span"));
    mounted.component("VProgressCircular", passthroughComponent("span"));
    mounted.component("VTooltip", passthroughComponent("aside"));
    const root = { tag: "root", children: [], props: {} };
    try {
      mounted.mount(root);
      const buttons = allNodes(root).filter((node) => node.tag === "button" && textOf(node).trim() === "Bring in main");
      expect(buttons).toHaveLength(1);
      const stopPropagation = vi.fn();
      buttons[0].props.onClick({ stopPropagation });
      expect(stopPropagation).toHaveBeenCalledTimes(1);
      expect(bringInBranch).toHaveBeenCalledWith("main");
    } finally {
      mounted.unmount();
    }
  });

  it("says nothing of it for a session level with the project's branch, or with nothing to bring it in", async () => {
    for (const [session, bringInBranch] of [[behindSession(null), vi.fn()], [behindSession({ branch: "main", behind: 2 }), null]]) {
      const app = createSSRApp(Vibe64SessionToolbar, toolbarProps(session, bringInBranch));
      app.provide(VIBE64_SESSION_TOOLTIP_KEY, createVibe64SessionTooltipState());
      const html = await renderToString(app);
      expect(html).not.toContain("Bring in main");
      expect(html.includes("2 commits behind main")).toBe(Boolean(session.repositoryWorkState.mainBehind));
    }
  });
});
