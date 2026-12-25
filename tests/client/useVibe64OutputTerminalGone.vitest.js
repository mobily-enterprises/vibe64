// The output terminal follows the status's active run. When the run leaves the status while this tab's stream to it is
// live, its terminal is cleared; when it leaves while the stream is lost (an outage, or the server dropped it), it is
// shown as ended with the output this tab kept, and never reconnected.
import { createRenderer, nextTick, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ terminal: null }));
vi.mock("@/composables/useVibe64Terminal.js", () => ({ useVibe64Terminal: () => mocks.terminal }));

import { useVibe64OutputTerminal } from "../../src/composables/useVibe64OutputTerminal.js";

let app = null;
let status;
let terminal;

function fakeTerminal() {
  const terminalSessionId = ref("");
  const terminalStatus = ref("");
  const fake = {
    applyTerminalSession: vi.fn((session, options) => {
      terminalSessionId.value = session.id;
      terminalStatus.value = session.status || options.fallbackStatus;
    }),
    closeTerminalSocket: vi.fn(),
    connectTerminalSocket: vi.fn(async () => true),
    disposeTerminalDisplay: vi.fn(),
    disposeTerminalUi: vi.fn(),
    resetTerminalDisplay: vi.fn(),
    resetTerminalSessionState: vi.fn(() => {
      terminalSessionId.value = "";
      terminalStatus.value = "";
    }),
    terminalConnectionStatus: ref("connected"),
    terminalError: ref("Socket refused."),
    terminalExitCode: ref(null),
    terminalExited: ref(false),
    terminalMetadata: ref({}),
    terminalSessionId,
    terminalStarting: ref(false),
    terminalStatus
  };
  return fake;
}

function mount() {
  status = ref({ activeTerminal: null });
  terminal = fakeTerminal();
  mocks.terminal = terminal;
  const outputs = {
    outputExecution: ref({}),
    outputTargets: ref([]),
    refresh: vi.fn(async () => {}),
    selectedSession: ref(null),
    sessionId: ref("session-1"),
    status,
    terminalDisplayed: ref(true)
  };
  let result;
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({
    setup() {
      result = useVibe64OutputTerminal({ outputs, projectSlug: ref("demo") });
      return () => null;
    }
  });
  app.mount({});
  return result;
}

const run = (id, extra = {}) => ({ id, status: "running", metadata: { outputTargetId: "app" }, ...extra });

async function attach(id = "run-1") {
  status.value = { activeTerminal: run(id) };
  await nextTick();
}

beforeEach(() => {
  terminal = null;
});
afterEach(() => {
  app?.unmount();
  app = null;
});

describe("a run that leaves the status", () => {
  it("attaches to a run and connects its stream", async () => {
    mount();
    await attach();
    expect(terminal.applyTerminalSession).toHaveBeenCalledWith(expect.objectContaining({ id: "run-1" }), { fallbackStatus: "running" });
    expect(terminal.connectTerminalSocket).toHaveBeenCalledOnce();
  });

  it("is cleared when its stream is live", async () => {
    const output = mount();
    await attach();
    status.value = { activeTerminal: null };
    await nextTick();
    expect(terminal.resetTerminalSessionState).toHaveBeenCalled();
    expect(terminal.terminalSessionId.value).toBe("");
    expect(output.terminalRunGone.value).toBe(false);
    expect(output.terminalVisible.value).toBe(false);
  });

  it.each(["disconnected", "reconnecting"])("is shown as ended, with its output kept, when its stream was %s", async (connection) => {
    const output = mount();
    await attach();
    terminal.terminalConnectionStatus.value = connection;
    for (const spy of [terminal.closeTerminalSocket, terminal.resetTerminalSessionState, terminal.resetTerminalDisplay]) spy.mockClear();
    status.value = { activeTerminal: null };
    await nextTick();

    expect(output.terminalRunGone.value).toBe(true);
    expect(terminal.terminalStatus.value).toBe("exited");
    expect(terminal.terminalError.value).toBe("");
    expect(terminal.closeTerminalSocket).toHaveBeenCalled();
    // Nothing of the run was cleared: its id and screen stay.
    expect(terminal.resetTerminalSessionState).not.toHaveBeenCalled();
    expect(terminal.resetTerminalDisplay).not.toHaveBeenCalled();
    expect(terminal.terminalSessionId.value).toBe("run-1");
    expect(output.terminalSubtitle.value).toBe("The run ended. Its output is what was kept.");
    expect(output.terminalVisible.value).toBe(true);
  });

  it("is never reconnected: the same run listed again stays ended, and a new run attaches afresh", async () => {
    const output = mount();
    await attach();
    terminal.terminalConnectionStatus.value = "disconnected";
    status.value = { activeTerminal: null };
    await nextTick();
    terminal.connectTerminalSocket.mockClear();
    terminal.applyTerminalSession.mockClear();

    status.value = { activeTerminal: run("run-1") };
    await nextTick();
    expect(output.terminalRunGone.value).toBe(true);
    expect(terminal.connectTerminalSocket).not.toHaveBeenCalled();
    expect(terminal.applyTerminalSession).not.toHaveBeenCalled();

    status.value = { activeTerminal: run("run-2") };
    await nextTick();
    expect(output.terminalRunGone.value).toBe(false);
    expect(terminal.applyTerminalSession).toHaveBeenCalledWith(expect.objectContaining({ id: "run-2" }), expect.anything());
    expect(terminal.connectTerminalSocket).toHaveBeenCalledOnce();
  });

  it("is cleared, not shown as ended, when the tab no longer has it attached, even though the stream is lost", async () => {
    const output = mount();
    await attach();
    output.clearStaleLaunchTerminal();
    terminal.terminalConnectionStatus.value = "disconnected";
    terminal.resetTerminalSessionState.mockClear();
    status.value = { activeTerminal: null };
    await nextTick();
    expect(output.terminalRunGone.value).toBe(false);
    expect(terminal.resetTerminalSessionState).toHaveBeenCalled();
    expect(terminal.terminalSessionId.value).toBe("");
  });

  it("ends only a run it attached to", async () => {
    const output = mount();
    output.endGoneLaunchTerminal();
    expect(output.terminalRunGone.value).toBe(false);
    expect(terminal.terminalStatus.value).toBe("");
  });
});

describe("an exited run's subtitle", () => {
  it.each([
    [null, "Exited"],
    [undefined, "Exited"],
    [0, "Exited"],
    [2, "Exited with code 2"]
  ])("says %s as %j", async (exitCode, words) => {
    const output = mount();
    await attach();
    terminal.terminalExitCode.value = exitCode ?? null;
    terminal.terminalStatus.value = "exited";
    expect(output.terminalSubtitle.value).toBe(words);
  });
});
