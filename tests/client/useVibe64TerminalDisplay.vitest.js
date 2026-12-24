import { nextTick, ref } from "vue";
import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ loads: [] }));

vi.mock("@/lib/xtermModuleLoader.js", () => ({
  loadXtermModules: vi.fn(() => new Promise((resolve, reject) => mocks.loads.push({ resolve, reject })))
}));
vi.mock("@jskit-ai/shell-web/client/asyncModuleRecovery", () => ({
  useShellAsyncModuleRecoveryRuntime: () => ({ notify: vi.fn() })
}));

import { loadXtermModules } from "@/lib/xtermModuleLoader.js";
import { useVibe64TerminalDisplay } from "../../src/composables/useVibe64TerminalDisplay.js";

function terminalConnection() {
  return { cancelTerminalResizeReport: vi.fn(), resetInitialTerminalResize: vi.fn(), resetReportedTerminalSize: vi.fn(),
    scheduleTerminalResizeReport: vi.fn(), sendTerminalData: vi.fn() };
}

// A stand-in for xterm that counts the terminals made.
function fakeXterm() {
  const terminals = [];
  const subscription = () => ({ dispose: vi.fn() });
  class Terminal {
    constructor() {
      this.cols = 80;
      this.rows = 24;
      terminals.push(this);
    }
    dispose() {}
    loadAddon() {}
    onData = subscription;
    onScroll = subscription;
    onSelectionChange = subscription;
    open() {}
    refresh() {}
    reset() {}
    write() {}
  }
  class FitAddon {
    fit() {}
  }
  return { library: { FitAddon, Terminal }, terminals };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useVibe64TerminalDisplay", () => {
  it("keeps one setup at a time when a setup from before a dispose settles late", async () => {
    const display = useVibe64TerminalDisplay({
      connection: { cancelTerminalResizeReport: vi.fn(), resetInitialTerminalResize: vi.fn(), resetReportedTerminalSize: vi.fn(),
        scheduleTerminalResizeReport: vi.fn(), sendTerminalData: vi.fn() },
      terminalHost: ref({ addEventListener: vi.fn(), replaceChildren: vi.fn() }),
      terminalError: ref(""),
      readOnly: () => false,
      fitOnResize: () => false,
      reportOutput: vi.fn()
    });
    const beforeDispose = display.setupTerminalUi();
    await vi.waitFor(() => expect(mocks.loads).toHaveLength(1));
    display.disposeTerminalDisplay();
    void display.setupTerminalUi();
    await vi.waitFor(() => expect(mocks.loads).toHaveLength(2));
    mocks.loads[0].reject(new Error("The old module load failed."));
    expect(await beforeDispose).toBe(false);
    // The newer setup is still under way: a third call joins it.
    void display.setupTerminalUi();
    await nextTick();
    await Promise.resolve();
    expect(loadXtermModules).toHaveBeenCalledTimes(2);
  });

  it("mounts nothing for a setup that a dispose overtook, so the display has one terminal", async () => {
    mocks.loads.length = 0;
    const windowEvents = { addEventListener: vi.fn(), removeEventListener: vi.fn(), setTimeout };
    vi.stubGlobal("window", windowEvents);
    const xterm = fakeXterm();
    const display = useVibe64TerminalDisplay({
      connection: terminalConnection(),
      terminalHost: ref({ addEventListener: vi.fn(), removeEventListener: vi.fn(), replaceChildren: vi.fn() }),
      terminalError: ref(""),
      readOnly: () => false,
      fitOnResize: () => false,
      reportOutput: vi.fn()
    });
    const beforeDispose = display.setupTerminalUi();
    await vi.waitFor(() => expect(mocks.loads).toHaveLength(1));
    display.disposeTerminalDisplay();
    const afterDispose = display.setupTerminalUi();
    await vi.waitFor(() => expect(mocks.loads).toHaveLength(2));

    mocks.loads[0].resolve(xterm.library);
    expect(await beforeDispose).toBe(false);
    expect(xterm.terminals).toHaveLength(0);
    mocks.loads[1].resolve(xterm.library);
    expect(await afterDispose).toBe(true);

    expect(xterm.terminals).toHaveLength(1);
    expect(windowEvents.addEventListener.mock.calls.filter(([event]) => event === "blur")).toHaveLength(1);
  });
});
