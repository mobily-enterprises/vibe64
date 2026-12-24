import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const xtermMock = vi.hoisted(() => {
  class FakeTerminal {
    static instances = [];

    constructor(options = {}) {
      this.cols = 93;
      this.options = options;
      this.rows = 28;
      FakeTerminal.instances.push(this);
    }

    dispose() {}
    focus() {}
    hasSelection() {
      return false;
    }
    loadAddon() {}
    open() {}
    onData() {
      return {
        dispose() {}
      };
    }
    onScroll() {
      return {
        dispose() {}
      };
    }
    onSelectionChange() {
      return {
        dispose() {}
      };
    }
    refresh() {}
    reset() {}
    scrollToBottom() {}
    write(_chunk, callback) {
      callback?.();
    }
  }

  class FakeFitAddon {
    fit() {}
  }

  return {
    FakeFitAddon,
    FakeTerminal,
    loadXtermModules: vi.fn()
  };
});

vi.mock("@xterm/xterm", () => ({
  Terminal: xtermMock.FakeTerminal
}));

vi.mock("@xterm/addon-fit", () => ({
  FitAddon: xtermMock.FakeFitAddon
}));

vi.mock("@/lib/xtermModuleLoader.js", () => ({
  loadXtermModules: xtermMock.loadXtermModules
}));

import {
  INVALID_TERMINAL_SIZE_ERROR,
  STUDIO_TERMINAL_SCROLLBACK_ROWS,
  reportableTerminalSize,
  terminalTranscriptTail,
  terminalResizeErrorMessage
} from "../../src/lib/studioTerminalSize.js";
import {
  useVibe64Terminal
} from "../../src/composables/useVibe64Terminal.js";
import {
  createWebSocketTerminalDriver
} from "../../src/lib/vibe64TerminalDriver.js";

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.listeners = new Map();
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  addEventListener(eventName, handler) {
    this.listeners.set(eventName, handler);
  }

  close() {
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatch("close");
  }

  disconnect() {
    if (this.readyState === FakeWebSocket.CLOSED) {
      return;
    }
    this.readyState = FakeWebSocket.CLOSED;
    this.dispatch("close");
  }

  dispatch(eventName, event = {}) {
    if (eventName === "open") {
      this.readyState = FakeWebSocket.OPEN;
    }
    this.listeners.get(eventName)?.(event);
  }

  send(message) {
    this.sent.push(JSON.parse(String(message || "{}")));
  }

  sentMessages() {
    return this.sent;
  }
}

// Every terminal a test makes is disposed in afterEach, so a failed assertion leaves no reconnecting socket behind.
const createdTerminals = [];
function createTerminal(options) {
  const terminal = useVibe64Terminal(options);
  createdTerminals.push(terminal);
  return terminal;
}

describe("useVibe64Terminal", () => {
  let originalWebSocket;
  let originalWindow;

  beforeEach(() => {
    originalWebSocket = globalThis.WebSocket;
    originalWindow = globalThis.window;
    FakeWebSocket.instances.length = 0;
    xtermMock.FakeTerminal.instances.length = 0;
    xtermMock.loadXtermModules.mockReset();
    xtermMock.loadXtermModules.mockResolvedValue({
      FitAddon: xtermMock.FakeFitAddon,
      Terminal: xtermMock.FakeTerminal
    });
    globalThis.WebSocket = FakeWebSocket;
    globalThis.window = {
      addEventListener() {},
      clearTimeout: globalThis.clearTimeout,
      removeEventListener() {},
      setTimeout: globalThis.setTimeout
    };
  });

  afterEach(() => {
    while (createdTerminals.length) createdTerminals.pop().disposeTerminalUi();
    globalThis.WebSocket = originalWebSocket;
    globalThis.window = originalWindow;
  });

  it("does not report transient terminal sizes that the PTY server rejects", () => {
    expect(reportableTerminalSize({
      cols: 19,
      rows: 30
    })).toBeNull();
    expect(reportableTerminalSize({
      cols: 80,
      rows: 4
    })).toBeNull();
    expect(reportableTerminalSize({
      cols: Number.NaN,
      rows: 30
    })).toBeNull();
  });

  it("normalizes valid terminal sizes before sending resize messages", () => {
    expect(reportableTerminalSize({
      cols: 120.8,
      rows: 32.4
    })).toEqual({
      cols: 120,
      rows: 32
    });
  });

  it("recognizes resize failures as non-fatal terminal messages", () => {
    expect(terminalResizeErrorMessage(INVALID_TERMINAL_SIZE_ERROR)).toBe(true);
    expect(terminalResizeErrorMessage("Terminal stream failed.")).toBe(false);
  });

  it("uses the shared finite client scrollback", async () => {
    const terminal = createTerminal({
      driver: testTerminalDriver()
    });
    terminal.terminalHost.value = fakeTerminalHost();

    await terminal.setupTerminalUi();

    expect(xtermMock.FakeTerminal.instances[0]?.options.scrollback).toBe(STUDIO_TERMINAL_SCROLLBACK_ROWS);
    expect(STUDIO_TERMINAL_SCROLLBACK_ROWS).toBe(300);
  });

  it("starts collapsed and exposes the current meaningful output line", () => {
    const terminal = createTerminal({
      driver: testTerminalDriver()
    });

    terminal.setTerminalOutput("Preparing\n\u001B[33mDownloaded 10%\u001B[0m\rDownloaded 90%\r");

    expect(terminal.terminalExpanded.value).toBe(false);
    expect(terminal.terminalSummaryLine.value).toBe("Downloaded 90%");
  });

  it("keeps one terminal display and socket while collapsing and expanding", async () => {
    const terminal = createTerminal({
      driver: testTerminalDriver()
    });
    terminal.terminalHost.value = fakeTerminalHost();
    await terminal.setupTerminalUi();
    terminal.applyTerminalSession({
      id: "terminal-1",
      status: "running"
    });
    const connected = terminal.connectTerminalSocket();
    const socket = FakeWebSocket.instances[0];
    socket.dispatch("open");
    await connected;

    terminal.expandTerminal();
    terminal.collapseTerminal();
    terminal.expandTerminal();
    await terminal.setupTerminalUi();

    expect(xtermMock.FakeTerminal.instances).toHaveLength(1);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(terminal.terminalConnectionStatus.value).toBe("connected");
    terminal.disposeTerminalUi();
  });

  it("retains only the shared 300-row transcript tail", () => {
    const transcript = Array.from({
      length: STUDIO_TERMINAL_SCROLLBACK_ROWS + 20
    }, (_value, index) => `line-${index + 1}`).join("\n");

    const tail = terminalTranscriptTail(transcript);

    expect(tail).not.toContain("line-20\n");
    expect(tail).toContain("line-21\n");
    expect(tail).toContain("line-320");
    expect(tail.split("\n")).toHaveLength(STUDIO_TERMINAL_SCROLLBACK_ROWS);
  });

  it("aborts terminal setup when the host is cleared while modules load", async () => {
    let resolveModules;
    xtermMock.loadXtermModules.mockReturnValueOnce(new Promise((resolve) => {
      resolveModules = resolve;
    }));
    const terminal = createTerminal({
      driver: testTerminalDriver()
    });
    terminal.terminalHost.value = fakeTerminalHost();

    const setup = terminal.setupTerminalUi();
    await flushPromises();
    expect(resolveModules).toBeTypeOf("function");

    terminal.terminalHost.value = null;
    resolveModules({
      FitAddon: xtermMock.FakeFitAddon,
      Terminal: xtermMock.FakeTerminal
    });

    await expect(setup).resolves.toBe(false);
    expect(xtermMock.FakeTerminal.instances).toHaveLength(0);
  });

  it("removes host listeners from the mounted terminal host when the ref changes", async () => {
    const terminal = createTerminal({
      driver: testTerminalDriver()
    });
    const mountedHost = fakeTerminalHost();
    const replacementHost = fakeTerminalHost();
    terminal.terminalHost.value = mountedHost;

    await terminal.setupTerminalUi();
    terminal.terminalHost.value = replacementHost;
    terminal.disposeTerminalUi();

    expect(mountedHost.removeEventListener).toHaveBeenCalledWith("focusin", expect.any(Function));
    expect(mountedHost.removeEventListener).toHaveBeenCalledWith("focusout", expect.any(Function));
    expect(replacementHost.removeEventListener).not.toHaveBeenCalled();
  });

  it("can refresh terminal metadata without erasing the current byte transcript", () => {
    const onOutput = vi.fn();
    const terminal = createTerminal({
      onOutput,
      driver: testTerminalDriver()
    });

    terminal.applyTerminalSession({
      id: "terminal-1",
      output: "initial output",
      status: "running"
    });
    terminal.applyTerminalSession({
      commandPreview: "codex",
      id: "terminal-1",
      status: "running"
    }, {
      preserveOutput: true
    });

    expect(terminal.terminalOutput.value).toBe("initial output");
    expect(onOutput).toHaveBeenCalledTimes(1);
  });

  it("notifies byte-stream observers when websocket output arrives", async () => {
    const onOutput = vi.fn();
    const terminal = createTerminal({
      onOutput,
      driver: testTerminalDriver()
    });

    terminal.applyTerminalSession({
      id: "terminal-1",
      status: "running"
    });
    const connected = terminal.connectTerminalSocket();
    const socket = FakeWebSocket.instances[0];
    socket.dispatch("open");
    await expect(connected).resolves.toBe(true);

    socket.dispatch("message", {
      data: JSON.stringify({
        chunk: "hello",
        type: "output"
      })
    });

    expect(terminal.terminalOutput.value).toBe("hello");
    expect(onOutput).toHaveBeenCalledWith({
      chunk: "hello",
      output: "hello",
      outputVersion: 0,
      source: "append"
    });
  });

  it("bounds the rolling websocket transcript without truncating the live chunk", async () => {
    const onOutput = vi.fn();
    const terminal = createTerminal({
      onOutput,
      driver: testTerminalDriver()
    });
    const transcript = Array.from({
      length: STUDIO_TERMINAL_SCROLLBACK_ROWS + 1
    }, (_value, index) => `line-${index + 1}`).join("\n");

    terminal.applyTerminalSession({
      id: "terminal-1",
      status: "running"
    });
    const connected = terminal.connectTerminalSocket();
    const socket = FakeWebSocket.instances[0];
    socket.dispatch("open");
    await expect(connected).resolves.toBe(true);
    socket.dispatch("message", {
      data: JSON.stringify({
        chunk: transcript,
        outputVersion: 1,
        type: "output"
      })
    });

    expect(terminal.terminalOutput.value).not.toContain("line-1\n");
    expect(terminal.terminalOutput.value).toContain("line-2\n");
    expect(terminal.terminalOutput.value).toContain("line-301");
    expect(onOutput).toHaveBeenLastCalledWith(expect.objectContaining({
      chunk: transcript,
      source: "append"
    }));
  });

  it("reconnects an attached terminal and restores its authoritative snapshot", async () => {
    const terminal = createTerminal({
      driver: testTerminalDriver(),
      reconnectDelayMs: 0,
      reconnectMaxDelayMs: 0
    });

    const attaching = terminal.attachTerminal({
      id: "terminal-1",
      output: "before outage\n",
      outputVersion: 1,
      status: "running"
    });
    const firstSocket = FakeWebSocket.instances[0];
    firstSocket.dispatch("open");
    await attaching;

    firstSocket.disconnect();

    expect(terminal.terminalConnectionStatus.value).toBe("reconnecting");
    expect(terminal.terminalError.value).toBe("");
    await vi.waitFor(() => {
      expect(FakeWebSocket.instances).toHaveLength(2);
    });

    const recoveredSocket = FakeWebSocket.instances[1];
    recoveredSocket.dispatch("open");
    recoveredSocket.dispatch("message", {
      data: JSON.stringify({
        session: {
          id: "terminal-1",
          output: "before outage\nafter outage\n",
          outputVersion: 2,
          status: "running"
        },
        type: "snapshot"
      })
    });
    await flushPromises();

    expect(terminal.terminalConnectionStatus.value).toBe("connected");
    expect(terminal.terminalSessionId.value).toBe("terminal-1");
    expect(terminal.terminalOutput.value).toBe("before outage\nafter outage\n");
    expect(terminal.terminalStatus.value).toBe("running");

    terminal.closeTerminalSocket();
  });

  it("does not retry a server protocol rejection as a transport outage", async () => {
    const terminal = createTerminal({
      driver: testTerminalDriver(),
      reconnectDelayMs: 0,
      reconnectMaxDelayMs: 0
    });

    const attaching = terminal.attachTerminal({
      id: "terminal-1",
      status: "running"
    });
    const socket = FakeWebSocket.instances[0];
    socket.dispatch("open");
    await attaching;

    socket.dispatch("message", {
      data: JSON.stringify({
        error: "Terminal access was rejected.",
        type: "error"
      })
    });
    socket.disconnect();
    await flushPromises();

    expect(terminal.terminalConnectionStatus.value).toBe("disconnected");
    expect(terminal.terminalError.value).toBe("Terminal access was rejected.");
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it("ignores stale snapshots that arrive after newer websocket output", async () => {
    const terminal = createTerminal({
      driver: testTerminalDriver()
    });

    terminal.applyTerminalSession({
      id: "terminal-1",
      output: "old",
      outputVersion: 1,
      status: "running"
    });
    const connected = terminal.connectTerminalSocket();
    const socket = FakeWebSocket.instances[0];
    socket.dispatch("open");
    await expect(connected).resolves.toBe(true);

    socket.dispatch("message", {
      data: JSON.stringify({
        chunk: " plus new",
        outputVersion: 2,
        type: "output"
      })
    });
    socket.dispatch("message", {
      data: JSON.stringify({
        session: {
          id: "terminal-1",
          output: "old",
          outputVersion: 1,
          status: "running"
        },
        type: "snapshot"
      })
    });

    expect(terminal.terminalOutput.value).toBe("old plus new");
  });

  it("ignores equal-version snapshots that do not extend the current output", () => {
    const terminal = createTerminal({
      driver: testTerminalDriver()
    });

    terminal.applyTerminalSession({
      id: "terminal-1",
      output: "draft in progress",
      outputVersion: 4,
      status: "running"
    });
    terminal.applyTerminalSession({
      id: "terminal-1",
      output: "draft",
      outputVersion: 4,
      status: "running"
    });

    expect(terminal.terminalOutput.value).toBe("draft in progress");
  });

  it("accepts an explicit transcript replacement from polling drivers", () => {
    const onOutput = vi.fn();
    const terminal = createTerminal({
      driver: testTerminalDriver(),
      onOutput
    });

    terminal.applyTerminalSession({
      id: "terminal-1",
      output: "old process output",
      status: "running"
    });
    terminal.applyTerminalSession({
      id: "terminal-1",
      output: "replacement output",
      status: "running"
    }, {
      replaceOutput: true
    });

    expect(terminal.terminalOutput.value).toBe("replacement output");
    expect(onOutput).toHaveBeenLastCalledWith(expect.objectContaining({
      source: "replacement"
    }));
  });

  it("emits settlement exactly once for a terminal session", () => {
    const onEvent = vi.fn();
    const terminal = createTerminal({
      driver: testTerminalDriver(),
      onEvent
    });

    terminal.applyTerminalSession({
      id: "terminal-1",
      status: "running"
    });
    terminal.applyTerminalSession({
      exitCode: 0,
      id: "terminal-1",
      status: "exited"
    });
    terminal.terminalError.value = "A late transport error";

    expect(onEvent.mock.calls
      .map(([event]) => event)
      .filter((event) => event.type === "settled")).toHaveLength(1);
  });

  it("supports named keys and rejects unknown key names", async () => {
    const terminal = createTerminal({
      driver: testTerminalDriver()
    });
    terminal.applyTerminalSession({
      id: "terminal-1",
      status: "running"
    });
    const connected = terminal.connectTerminalSocket();
    const socket = FakeWebSocket.instances[0];
    socket.dispatch("open");
    await connected;

    await expect(terminal.sendTerminalKey("escape")).resolves.toBe(true);
    expect(socket.sentMessages()).toContainEqual({
      data: "\u001b",
      type: "input"
    });
    expect(() => terminal.sendTerminalKey("unknown")).toThrow(/Unsupported terminal key/u);
  });

  it("detaches shared sessions without losing their transcript", () => {
    const terminal = createTerminal({
      driver: testTerminalDriver()
    });
    terminal.applyTerminalSession({
      id: "terminal-1",
      output: "retained output",
      status: "running"
    });

    terminal.detachTerminal();

    expect(terminal.terminalSessionId.value).toBe("");
    expect(terminal.terminalOutput.value).toBe("retained output");
  });

  it("can emit a named policy event when output content appears", () => {
    const onEvent = vi.fn();
    const terminal = createTerminal({
      driver: testTerminalDriver(),
      initiallyExpanded: false,
      initiallyVisible: false,
      matchers: [{
        id: "runner-ready",
        pattern: "RUNNER READY"
      }],
      onEvent,
      policies: [{
        actions: [
          "expand",
          {
            eventType: "runner-ready",
            type: "emit"
          }
        ],
        id: "announce-runner-ready",
        on: "match:runner-ready"
      }]
    });

    terminal.applyTerminalSession({
      id: "terminal-1",
      output: "RUNNER READY",
      status: "running"
    });

    expect(terminal.terminalVisible.value).toBe(true);
    expect(terminal.terminalExpanded.value).toBe(true);
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: "terminal-1",
      type: "runner-ready"
    }));
  });

  // The reopened socket is opened before its snapshot arrives, so a resize could be sent on it: with live resize
  // disabled none is, and with it enabled the same steps send the size again.
  it.each([
    { liveResize: false, reopenedMessages: [] },
    { liveResize: true, reopenedMessages: [{ cols: 93, rows: 28, type: "resize" }] }
  ])("reports the size again after a reconnect only with live resize (live resize: $liveResize)", async ({
    liveResize,
    reopenedMessages
  }) => {
    const terminal = createTerminal({
      driver: testTerminalDriver(),
      liveResize
    });
    terminal.terminalHost.value = fakeTerminalHost();

    await terminal.setupTerminalUi();
    terminal.applyTerminalSession({
      id: "terminal-1",
      status: "running"
    });

    const firstSocket = FakeWebSocket.instances[0];
    firstSocket.dispatch("open");
    await flushPromises();

    expect(firstSocket.sentMessages()).toEqual([{
      cols: 93,
      rows: 28,
      type: "resize"
    }]);

    terminal.closeTerminalSocket();
    const reconnected = terminal.connectTerminalSocket();
    const reopenedSocket = FakeWebSocket.instances[1];
    reopenedSocket.dispatch("open");
    await expect(reconnected).resolves.toBe(true);
    reopenedSocket.dispatch("message", {
      data: JSON.stringify({
        session: {
          id: "terminal-1",
          status: "running"
        },
        type: "snapshot"
      })
    });
    await terminal.setupTerminalUi();
    await flushPromises();

    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(reopenedSocket.sentMessages()).toEqual(reopenedMessages);
    terminal.closeTerminalSocket();
  });
});

async function flushPromises() {
  for (let index = 0; index < 6; index += 1) {
    await Promise.resolve();
  }
}

function testTerminalDriver() {
  return createWebSocketTerminalDriver({
    webSocketUrl: (terminalId) => `ws://terminal/${terminalId}`
  });
}

function fakeTerminalHost() {
  return {
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    replaceChildren: vi.fn()
  };
}
