import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const lifecycleMock = vi.hoisted(() => ({
  connectBrowserLifecycleSocket: vi.fn()
}));

vi.mock("../../src/lib/browserLifecycle.js", () => ({
  connectBrowserLifecycleSocket: lifecycleMock.connectBrowserLifecycleSocket
}));

import {
  bootBrowserLifecycle
} from "../../src/lib/browserLifecycleBootstrap.js";

describe("browser lifecycle bootstrap", () => {
  it("opens the lifecycle socket from app startup", () => {
    const options = {
      browserWindow: {}
    };

    bootBrowserLifecycle(options);

    expect(lifecycleMock.connectBrowserLifecycleSocket).toHaveBeenCalledWith(options);
  });

  // The socket opens only if the app's entry point calls the bootstrap (a mock of the socket cannot show that).
  it("is called by the app's entry point", () => {
    const main = readFileSync(new URL("../../src/main.js", import.meta.url), "utf8");

    expect(main).toMatch(/import\s*\{[^}]*\bbootBrowserLifecycle\b[^}]*\}\s*from\s*"[^"]*browserLifecycleBootstrap\.js"/u);
    expect(main).toMatch(/^bootBrowserLifecycle\(\);/mu);
  });
});
