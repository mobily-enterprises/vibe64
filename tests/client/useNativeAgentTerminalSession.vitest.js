import { effectScope, reactive, ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ closeAgentTerminal: null, driverOptions: null }));

vi.mock("@/composables/useVibe64TerminalCommands.js", () => ({
  useVibe64TerminalCommands: () => ({
    closeAgentTerminal: (...args) => mocks.closeAgentTerminal(...args),
    sendAgentTerminalText: vi.fn(),
    startAgentTerminal: vi.fn()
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
});
