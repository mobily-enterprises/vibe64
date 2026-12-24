import { readFileSync } from "node:fs";
import { compileTemplate } from "@vue/compiler-sfc";
import { renderToString } from "@vue/server-renderer";
import { transformSync } from "esbuild";
import * as vue from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

// The session activity's other parts are stand-ins: only its connection row is shown here.
vi.mock("@local/vibe64-ai-tasks/client", () => ({ VIBE64_AI_TASKS_KEY: Symbol("aiTasks"), Vibe64AiTaskButton: { render: () => null } }));
vi.mock("@/components/studio/vibe64-session/Vibe64SessionArchiveProblem.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/vibe64-session/WorkspaceSetupToolRows.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/repository/GitStandInIdentityNotice.vue", () => ({ default: { render: () => null } }));
vi.mock("@/components/studio/Vibe64TemporaryActionTerminal.vue", () => ({ default: { render: () => null } }));

import { VIBE64_AI_TASKS_KEY } from "@local/vibe64-ai-tasks/client";
import { useVibe64BoundedSpinner } from "../../src/composables/useVibe64BoundedSpinner.js";
import Vibe64AutopilotActivity from "../../src/components/studio/vibe64-session/Vibe64AutopilotActivity.vue";

const apps = [];
afterEach(() => {
  for (const app of apps.splice(0)) app.unmount();
  vi.useRealTimers();
});

describe("bounded spinner", () => {
  it("spins for the first ten seconds of the work, then holds still until it starts again", async () => {
    vi.useFakeTimers();
    const working = vue.ref(false);
    const scope = vue.effectScope();
    const spinning = scope.run(() => useVibe64BoundedSpinner(() => working.value));
    expect(spinning.value).toBe(false);

    working.value = true;
    await vue.nextTick();
    expect(spinning.value).toBe(true);
    vi.advanceTimersByTime(9_999);
    expect(spinning.value).toBe(true);
    vi.advanceTimersByTime(1);
    expect(spinning.value).toBe(false);

    working.value = false;
    await vue.nextTick();
    expect(spinning.value).toBe(false);
    working.value = true;
    await vue.nextTick();
    expect(spinning.value).toBe(true);

    scope.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts spinning at once for work already in progress", () => {
    vi.useFakeTimers();
    const scope = vue.effectScope();
    const spinning = scope.run(() => useVibe64BoundedSpinner(() => true, { ms: 50 }));
    expect(spinning.value).toBe(true);
    vi.advanceTimersByTime(50);
    expect(spinning.value).toBe(false);
    scope.stop();
  });

  it("spins the session's Reconnect for its first ten seconds, then shows it still with its icon", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const props = vue.reactive({ agentConnectionStatus: "reconnecting", retryAgentConnection() {} });
    const activity = mountActivity({ props });
    // The row as the session activity draws it at this moment.
    const row = () => renderConnectionRow({ props, reconnectSpinning: activity.reconnectSpinning });

    let html = await row();
    expect(html).toContain("Reconnect");
    expect(html).toMatch(LOADING);
    expect(html).not.toContain("$update");

    vi.advanceTimersByTime(10_000);
    html = await row();
    expect(html).not.toMatch(LOADING);
    expect(html).toMatch(/prepend-?icon="\$update"/iu);

    // Another state shows neither; a new reconnect spins again from its start.
    props.agentConnectionStatus = "disconnected";
    await vue.nextTick();
    html = await row();
    expect(html).not.toMatch(LOADING);
    expect(html).not.toContain("$update");
    props.agentConnectionStatus = "reconnecting";
    await vue.nextTick();
    expect(await row()).toMatch(LOADING);
  });
});

// The stand-in button shows its loading attribute as written: "true" while the spinner shows.
const LOADING = /\sloading="true"/u;

// The session activity's own setup, on a view holding these members.
function mountActivity(view) {
  const app = vue.createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} })
    .createApp({ ...Vibe64AutopilotActivity, render: () => null }, { view });
  app.provide(vue.ssrContextKey, { modules: new Set() });
  app.provide(VIBE64_AI_TASKS_KEY, { task: null, projection: {} });
  app.mount({});
  apps.push(app);
  return app._instance.setupState;
}

// The session activity's connection row from its own template, with stand-ins that show each button's attributes.
const activityPath = new URL("../../src/components/studio/vibe64-session/Vibe64AutopilotActivity.vue", import.meta.url).pathname;
const connectionRowRender = (() => {
  const source = readFileSync(activityPath, "utf8").match(/<v-sheet\s+v-if="connectionRecoveryVisible"[\s\S]*?<\/v-sheet>/u)?.[0];
  const compiled = compileTemplate({ source, filename: activityPath, id: "reconnect-row" });
  if (compiled.errors.length) throw new Error(String(compiled.errors[0]));
  const module = { exports: {} };
  new Function("require", "module", "exports", transformSync(compiled.code, { format: "cjs" }).code)(() => vue, module, module.exports);
  return module.exports.render;
})();

function renderConnectionRow(state) {
  const app = vue.createSSRApp({
    setup: () => ({ connectionRecoveryVisible: true, assistantAccountUnavailable: false,
      requestVibe64AccountConnectionsDialog() {}, requestSessionRenewal() {}, ...state }),
    render: connectionRowRender
  });
  for (const name of ["v-sheet", "v-btn"]) {
    app.component(name, { setup: (_, { attrs, slots }) => () => vue.h(name === "v-btn" ? "button" : "section", attrs, slots.default?.()) });
  }
  return renderToString(app);
}
