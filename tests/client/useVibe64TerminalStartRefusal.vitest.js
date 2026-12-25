// A terminal started on a driver that only attaches to sessions its owner started: the person is told, not left with a
// launcher that opens and shows nothing while a rejected promise goes to the console.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/xtermModuleLoader.js", () => ({ loadXtermModules: vi.fn() }));

import { useVibe64Terminal } from "../../src/composables/useVibe64Terminal.js";
import { createWebSocketTerminalDriver } from "../../src/lib/vibe64TerminalDriver.js";

describe("useVibe64Terminal start refusal", () => {
  it("says a driver that cannot start sessions cannot, and rejects nothing", async () => {
    const terminal = useVibe64Terminal({
      driver: createWebSocketTerminalDriver({ webSocketUrl: (terminalId) => `ws://terminal/${terminalId}` })
    });

    await expect(terminal.startTerminal({})).resolves.toBe(false);

    expect(terminal.terminalError.value).toBe("This terminal cannot start a new session here.");
    expect(terminal.terminalStarting.value).toBe(false);
  });
});
