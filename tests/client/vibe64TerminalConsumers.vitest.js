import { readFileSync } from "node:fs";
import path from "node:path";
import { createRenderer, defineComponent, h, nextTick, reactive, ssrContextKey } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/studio/Vibe64Terminal.vue", () => ({ default: defineComponent({ render: () => null }) }));

import Vibe64InteractiveTerminal from "../../src/components/studio/Vibe64InteractiveTerminal.vue";

// Its own behaviour is its setup (the exit watcher); what it draws is the mocked terminal.
const InteractiveTerminal = { ...Vibe64InteractiveTerminal, render: () => null };
const mountedApps = [];
afterEach(() => {
  for (const app of mountedApps.splice(0)) app.unmount();
});

/** The interactive terminal over a terminal that reports `terminal`, and the clean exits it announces. */
function mountInteractiveTerminal(terminal, props = {}) {
  const cleanExits = [];
  const renderer = createRenderer({
    createComment: () => ({}), createElement: () => ({}), createText: () => ({}), insert() {}, nextSibling: () => null,
    parentNode: () => null, patchProp() {}, remove() {}, setElementText() {}, setText() {}
  });
  const app = renderer.createApp({
    render: () => h(InteractiveTerminal, { ...props, terminal, onCleanExit: (event) => cleanExits.push(event) })
  });
  app.provide(ssrContextKey, { modules: new Set() });
  app.mount({});
  mountedApps.push(app);
  return cleanExits;
}

async function moveTo(terminal, fields) {
  Object.assign(terminal, fields);
  await nextTick();
}

const codexTerminalConsumerPath = path.resolve("src/components/studio/Vibe64CodexSession.vue");
const codexTerminalPresentationPath = path.resolve("src/composables/useCodexTerminalPresentation.js");
const interactiveTerminalPath = path.resolve(
  "src/components/studio/Vibe64InteractiveTerminal.vue"
);
const launchTerminalConsumerPath = path.resolve("src/components/studio/Vibe64OutputControls.vue");
const launchToolbarPath = path.resolve("src/components/studio/Vibe64OutputToolbar.vue");
const launchTerminalStatePath = path.resolve("src/composables/useVibe64OutputLaunch.js");
const launchTerminalSurfaceStatePath = path.resolve(
  "src/composables/useVibe64OutputControlsSurface.js"
);
const longRunningTerminalPath = path.resolve(
  "src/components/studio/Vibe64LongRunningTerminal.vue"
);
const openCodeTerminalConsumerPath = path.resolve(
  "src/components/studio/Vibe64NativeAgentSession.vue"
);
const openCodeTerminalSessionPath = path.resolve("src/composables/useNativeAgentTerminalSession.js");
const temporaryActionTerminalPath = path.resolve(
  "src/components/studio/Vibe64TemporaryActionTerminal.vue"
);
const runtimeHostPath = path.resolve(
  "src/components/studio/vibe64-session/Vibe64SessionRuntimeHost.vue"
);
const autopilotStatePath = path.resolve("src/composables/useVibe64AutopilotView.js");
const providerTerminalConsumerPath = path.resolve(
  "packages/vibe64-accounts/src/client/studio/ProviderAccountsSetup.vue"
);

describe("Vibe64 interactive terminal lifecycle", () => {
  it("announces a clean exit once, for the session that was running, so its consumer closes the terminal", async () => {
    const terminal = reactive({ terminalSessionId: "terminal-1", terminalStatus: "running", terminalExitCode: null });
    const cleanExits = mountInteractiveTerminal(terminal);
    await moveTo(terminal, { terminalStatus: "exited", terminalExitCode: 0 });
    expect(cleanExits).toEqual([{ terminalSessionId: "terminal-1" }]);
  });

  it.each([
    ["a failed exit", { terminalStatus: "exited", terminalExitCode: 2 }, {}],
    ["an exit its owner asked not to close on", { terminalStatus: "exited", terminalExitCode: 0 }, { closeOnCleanExit: false }]
  ])("announces nothing for %s", async (_name, change, props) => {
    const terminal = reactive({ terminalSessionId: "terminal-1", terminalStatus: "running", terminalExitCode: null });
    const cleanExits = mountInteractiveTerminal(terminal, props);
    await moveTo(terminal, change);
    expect(cleanExits).toEqual([]);
  });

  it("announces nothing for a terminal that was never running when it exited", async () => {
    const terminal = reactive({ terminalSessionId: "terminal-1", terminalStatus: "starting", terminalExitCode: null });
    const cleanExits = mountInteractiveTerminal(terminal);
    await moveTo(terminal, { terminalStatus: "exited", terminalExitCode: 0 });
    expect(cleanExits).toEqual([]);
  });
});

// What each consumer wires around that terminal is checked in its source here, until it is rendered: the Codex and
// native-agent sessions mount in vibe64PtyConsumerBehavior.vitest.js with the same terminal mocks.
describe("Vibe64 terminal consumers", () => {
  it("uses the three terminal lifecycles without changing a session's assistant", () => {
    const codex = readFileSync(codexTerminalConsumerPath, "utf8");
    const interactive = readFileSync(interactiveTerminalPath, "utf8");
    const launch = readFileSync(launchTerminalConsumerPath, "utf8");
    const launchToolbar = readFileSync(launchToolbarPath, "utf8");
    const launchState = readFileSync(launchTerminalStatePath, "utf8");
    const launchSurfaceState = readFileSync(launchTerminalSurfaceStatePath, "utf8");
    const longRunning = readFileSync(longRunningTerminalPath, "utf8");
    const openCode = readFileSync(openCodeTerminalConsumerPath, "utf8") + readFileSync(openCodeTerminalSessionPath, "utf8");
    const runtimeHost = readFileSync(runtimeHostPath, "utf8");
    const autopilotState = readFileSync(autopilotStatePath, "utf8");
    const temporaryAction = readFileSync(temporaryActionTerminalPath, "utf8");
    const provider = readFileSync(providerTerminalConsumerPath, "utf8");

    expect(codex).toContain("<Vibe64InteractiveTerminal");
    expect(codex).toContain("mobile-takeover");
    expect(codex).toContain(":stage=\"terminalSubtitle\"");
    expect(codex).toContain("show-copy");
    expect(codex).toContain('@clean-exit="closeTerminal"');
    expect(codex).not.toContain(':loading="terminalStarting"');
    expect(codex).toContain(':aria-busy="terminalStarting ? \'true\' : undefined"');
    expect(readFileSync(codexTerminalPresentationPath, "utf8")).toContain('return "Starting Codex…";');
    expect(codex).not.toContain(":collapsible");
    expect(interactive).toContain(':collapsible="false"');
    expect(interactive).toContain('emit("clean-exit"');

    expect(openCode).toContain("<Vibe64InteractiveTerminal");
    expect(openCode).toContain("useVibe64TerminalCommands");
    expect(openCode).toContain("startAgentTerminal(sessionId.value)");
    expect(openCode).toContain('@clean-exit="closeTerminal"');
    expect(openCode).not.toContain('@interrupt="terminalController.sendCtrlC"');

    expect(launch).toContain('v-if="embeddedTerminalSurfaceVisible"');
    expect(launch).toContain('v-if="!embeddedPreview && terminalWindowVisible"');
    const toolbarTeleport = launch.match(/<Teleport\b[^>]*>/u)?.[0] || "";
    expect(toolbarTeleport).toContain(":disabled=\"!toolbarTarget\"");
    expect(toolbarTeleport).toContain(":to=\"toolbarTarget || 'body'\"");
    expect(toolbarTeleport).not.toContain("v-if=");
    expect(launch.match(/<Vibe64LongRunningTerminal/gu)).toHaveLength(2);
    expect(launch.match(/show-copy/gu)).toHaveLength(2);
    expect(launch.match(/@update:open="setTerminalExpanded"/gu)).toHaveLength(2);
    expect(launchToolbar).toContain('aria-label="Show run output"');
    expect(launchToolbar).toContain("icon=\"$terminal\"");
    expect(launchState).toContain("terminalExpanded.value = false;");
    expect(launchState).not.toContain('launchTarget.defaultDisplay !== "minimized"');
    expect(launchSurfaceState).toMatch(
      /function showLaunchLog\(\) \{\s+collapsePreviewToolbar\(\);\s+previewLogVisible\.value = true;/u
    );
    // When the long-running and temporary action terminals show, open, collapse and dismiss is rendered in
    // vibe64TerminalLifecycleComponents.vitest.js.
    expect(longRunning).toContain("mobile-takeover");
    expect(longRunning).toContain("props.terminal.closeTerminalSocket()");
    expect(temporaryAction).toContain('props.status === "required"');

    expect(runtimeHost).toContain("selectedAssistantTerminal === 'codex'");
    expect(runtimeHost).toContain("selectedAssistantTerminal === 'native'");
    expect(runtimeHost).not.toContain('engineId || "codex"');
    expect(runtimeHost).not.toMatch(/<Vibe64NativeAgentSession\s+v-else(?:\s|>)/u);
    expect(autopilotState).not.toContain("assistantEngineId === 'codex'");
    expect(autopilotState).not.toContain("assistantEngineId.value");

    // Provider authentication remains its own interactive-login surface.
    expect(provider).toContain(":expanded=\"authTerminalExpanded\"");
    expect(provider).toContain("mobile-takeover");
    expect(provider).toContain("show-copy");
    expect(provider).toContain(":stage=\"authTerminalStage\"");
    // Sign-in buttons show their own waiting state; the terminal surface does not.
    expect(provider.match(/<Vibe64Terminal\b[^>]*>/u)[0]).not.toContain(":loading=");
    expect(provider).not.toContain("<details");
    expect(provider).not.toContain("Show login output");
    expect(provider).not.toContain("View terminal");
    expect(provider).toContain('accountsLoading ? "Refreshing…" : "Refresh"');
    expect(provider).toContain('logoutAccountId === account.id ? "Disconnecting…" : "Disconnect"');
    expect(provider).toContain("logoutAccountId === account.id || !account.connected");
    expect(provider).toContain("Use this only if the login asks for terminal input.");
  });
});
