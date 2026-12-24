import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTerminalPolicyEngine
} from "../../src/lib/vibe64TerminalPolicies.js";

describe("Vibe64 terminal policies", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("runs named actions once per terminal session", () => {
    const expand = vi.fn();
    const engine = createTerminalPolicyEngine({
      actions: { expand },
      currentSessionId: () => "terminal-1",
      policies: [{
        action: "expand",
        id: "expand-on-error",
        on: "error"
      }]
    });

    engine.handle({ sessionId: "terminal-1", type: "error" });
    engine.handle({ sessionId: "terminal-1", type: "error" });

    expect(expand).toHaveBeenCalledTimes(1);
  });

  it("cancels delayed actions when the session changes", async () => {
    let sessionId = "terminal-1";
    const hide = vi.fn();
    const engine = createTerminalPolicyEngine({
      actions: { hide },
      currentSessionId: () => sessionId,
      policies: [{
        actions: [{
          delayMs: 100,
          type: "hide"
        }],
        id: "hide-on-success",
        on: "exit",
        when: (event) => event.exitCode === 0
      }]
    });

    engine.handle({
      exitCode: 0,
      sessionId,
      type: "exit"
    });
    sessionId = "terminal-2";
    await vi.advanceTimersByTimeAsync(100);

    expect(hide).not.toHaveBeenCalled();
  });

  it("runs a delayed action after its delay while its session is still current", async () => {
    const hide = vi.fn();
    const engine = createTerminalPolicyEngine({
      actions: { hide },
      currentSessionId: () => "terminal-1",
      policies: [{ actions: [{ delayMs: 100, type: "hide" }], id: "hide-on-success", on: "exit" }]
    });
    const event = { exitCode: 0, sessionId: "terminal-1", type: "exit" };

    expect(engine.handle(event)).toEqual(["hide-on-success"]);
    await vi.advanceTimersByTimeAsync(99);
    expect(hide).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(hide).toHaveBeenCalledExactlyOnceWith({ delayMs: 100, event, type: "hide" });
  });

  it("runs a policy only for the events it is on and its condition accepts", () => {
    const expand = vi.fn();
    const engine = createTerminalPolicyEngine({
      actions: { expand },
      currentSessionId: () => "terminal-1",
      policies: [{ action: "expand", id: "expand-on-failure", on: ["exit", "error"], when: (event) => event.exitCode !== 0 }]
    });

    expect(engine.handle({ type: "output" })).toEqual([]);
    expect(engine.handle({ exitCode: 0, type: "exit" })).toEqual([]);
    expect(engine.handle({ exitCode: 2, type: "exit" })).toEqual(["expand-on-failure"]);
    expect(expand).toHaveBeenCalledTimes(1);
  });

  it("runs a policy on every event with on \"*\" and every time with once: false", () => {
    const focus = vi.fn();
    const engine = createTerminalPolicyEngine({
      actions: { focus },
      currentSessionId: () => "terminal-1",
      policies: [{ action: "focus", id: "focus-always", on: "*", once: false }]
    });

    engine.handle({ type: "output" });
    engine.handle({ type: "exit" });
    engine.handle({ type: "exit" });

    expect(focus).toHaveBeenCalledTimes(3);
  });

  it("runs a once policy again after a reset, and drops the actions still waiting", async () => {
    const hide = vi.fn();
    const expand = vi.fn();
    const engine = createTerminalPolicyEngine({
      actions: { expand, hide },
      currentSessionId: () => "terminal-1",
      policies: [{ actions: ["expand", { delayMs: 100, type: "hide" }], id: "expand-then-hide", on: "exit" }]
    });

    engine.handle({ type: "exit" });
    engine.reset();
    await vi.advanceTimersByTimeAsync(100);
    expect(hide).not.toHaveBeenCalled();
    engine.handle({ type: "exit" });

    expect(expand).toHaveBeenCalledTimes(2);
  });
});
