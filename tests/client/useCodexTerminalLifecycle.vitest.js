import { effectScope, ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ attachmentOptions: null }));

vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", () => ({
  useRealtimeEvent: () => ({ active: { value: false } })
}));
vi.mock("@/composables/useAgentTerminalAttachments.js", () => ({
  useAgentTerminalAttachments: (options) => {
    mocks.attachmentOptions = options;
    return { abandonAttachments: vi.fn(async () => []), clearAttachmentStatus: vi.fn(), resetAttachmentDragState: vi.fn() };
  }
}));
vi.mock("@/lib/vibe64AccountConnectionsDialog.js", () => ({ requestVibe64AccountConnectionsDialog: vi.fn() }));

import { useCodexTerminalLifecycle } from "../../src/composables/useCodexTerminalLifecycle.js";

const scopes = [];

afterEach(() => {
  for (const scope of scopes.splice(0)) scope.stop();
});

function mountLifecycle(codexCommands) {
  const terminalController = {
    attachTerminal: vi.fn(),
    closeTerminal: vi.fn(async () => true),
    closeTerminalSocket: vi.fn(),
    connectTerminalSocket: vi.fn(async () => true),
    focusTerminal: vi.fn(),
    resetTerminalDisplay: vi.fn(),
    resetTerminalSessionState: vi.fn(),
    sendTerminalData: vi.fn(async () => true),
    terminalCommandPreview: ref(""),
    terminalError: ref(""),
    terminalExited: ref(false),
    terminalSessionId: ref(""),
    terminalStarting: ref(false),
    terminalStatus: ref("")
  };
  const scope = effectScope();
  scopes.push(scope);
  const lifecycle = scope.run(() => useCodexTerminalLifecycle({
    props: { readOnly: false },
    emit: vi.fn(),
    codexCommands,
    terminalController,
    sessionId: ref("session-1"),
    serverTerminalSession: ref({ commandPreview: "", id: "", status: "" }),
    staleTerminalSessionIds: ref(new Set()),
    canUseTerminal: ref(true),
    terminalCanStart: ref(true),
    hasTerminalSession: ref(false),
    terminalReconnectRequired: ref(false),
    terminalAttachmentsEnabled: ref(true),
    componentMounted: ref(true)
  }));
  return { lifecycle, ensureTerminalReady: mocks.attachmentOptions.ensureTerminalReady };
}

describe("useCodexTerminalLifecycle", () => {
  it("keeps one start at a time when a start from before a detach settles late", async () => {
    const starts = [];
    const codexCommands = {
      startAgentTerminal: vi.fn(() => new Promise((resolve) => starts.push(resolve)))
    };
    const { lifecycle, ensureTerminalReady } = mountLifecycle(codexCommands);
    const beforeDetach = ensureTerminalReady();
    lifecycle.detachTerminal();
    const newerStart = ensureTerminalReady();
    expect(codexCommands.startAgentTerminal).toHaveBeenCalledTimes(2);
    starts[0]({ ok: false, error: "The old session's terminal is gone." });
    await beforeDetach;
    // The newer start is still under way: a third call joins it.
    const joined = ensureTerminalReady();
    expect(codexCommands.startAgentTerminal).toHaveBeenCalledTimes(2);
    // End the held start, so nothing is left waiting when the test ends.
    starts[1]({ ok: false, error: "The newer start ended." });
    await Promise.allSettled([newerStart, joined]);
  });
});
