import { effectScope, reactive, ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ closeAgentTerminal: null, driverOptions: null, startAgentTerminal: null }));

vi.mock("@/composables/useVibe64TerminalCommands.js", () => ({
  useVibe64TerminalCommands: () => ({
    closeAgentTerminal: (...args) => mocks.closeAgentTerminal(...args),
    sendAgentTerminalText: vi.fn(),
    startAgentTerminal: (...args) => mocks.startAgentTerminal(...args)
  })
}));
vi.mock("@/composables/useVibe64AttachmentCommands.js", () => ({
  useVibe64AttachmentCommands: () => ({ deleteAttachment: vi.fn(), uploadAttachment: vi.fn() })
}));
vi.mock("@/lib/vibe64TerminalDriver.js", () => ({
  createWebSocketTerminalDriver: (options) => {
    mocks.driverOptions = options;
    return {};
  }
}));
vi.mock("@/composables/useVibe64Terminal.js", () => ({
  useVibe64Terminal: () => ({
    applyTerminalSession: vi.fn(),
    closeTerminal: vi.fn(),
    closeTerminalSocket: vi.fn(),
    connectTerminalSocket: vi.fn(),
    disposeTerminalUi: vi.fn(),
    focusTerminal: vi.fn(),
    resetTerminalDisplay: vi.fn(),
    resetTerminalSessionState: vi.fn(),
    terminalCommandPreview: ref(""),
    terminalError: ref(""),
    terminalExited: ref(false),
    terminalSessionId: ref(""),
    terminalStarting: ref(false),
    terminalStatus: ref("")
  })
}));

import { useNativeAgentTerminalSession } from "../../src/composables/useNativeAgentTerminalSession.js";

const scopes = [];

afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop();
});

function mountNativeSession(engineId) {
  const props = reactive({
    allowStart: true, displayMode: "inline", listenWhenHidden: false, readOnly: false, visible: true,
    session: { assistantSelection: { engineId }, sessionId: "session-1", sourcePath: "/work/session-1" }
  });
  const scope = effectScope();
  scopes.push(scope);
  return scope.run(() => useNativeAgentTerminalSession({ props, emit: vi.fn() }));
}

describe("useNativeAgentTerminalSession", () => {
  it("names the session's own assistant when its terminal process could not be stopped", async () => {
    mocks.closeAgentTerminal = vi.fn().mockResolvedValue({ ok: false });
    const native = mountNativeSession("claude");
    expect(native.assistantLabel.value).toBe("Claude Code");
    await expect(mocks.driverOptions.closeSession("terminal-1"))
      .rejects.toThrow("Claude Code terminal process could not be stopped.");
    expect(mocks.closeAgentTerminal).toHaveBeenCalledWith("session-1", "terminal-1");
  });

  // Restart closes the running terminal, then starts a new one: pressed again while that runs, it sends nothing more.
  it("sends one close and one start when Restart is pressed twice while it runs, and restarts again once it ends", async () => {
    let finishClosing;
    mocks.startAgentTerminal = vi.fn().mockResolvedValue({ id: "terminal-2", status: "running" });
    const native = mountNativeSession("claude");
    native.terminalSessionId.value = "terminal-1";
    const closeTerminal = native.terminalController.closeTerminal;
    closeTerminal.mockImplementation(() => new Promise((resolve) => { finishClosing = () => resolve(true); }));

    const first = native.restartTerminal();
    const second = native.restartTerminal();
    await vi.waitFor(() => expect(closeTerminal).toHaveBeenCalledTimes(1));
    finishClosing();
    await Promise.all([first, second]);
    expect(closeTerminal).toHaveBeenCalledTimes(1);
    expect(mocks.startAgentTerminal).toHaveBeenCalledTimes(1);

    closeTerminal.mockResolvedValue(true);
    await native.restartTerminal();
    expect(closeTerminal).toHaveBeenCalledTimes(2);
    expect(mocks.startAgentTerminal).toHaveBeenCalledTimes(2);
  });
});
