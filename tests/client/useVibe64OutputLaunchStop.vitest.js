// Stopping and closing an output run: Stop asks the server, reads the outputs again and waits (at most 50 reads, 100 ms
// apart) for the run to stop, reporting whether it did; a refused Stop shows its error; and closing a run the server no
// longer has clears it without asking the server.
import { createRenderer, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ answers: {}, calls: [] }));
// useCommand's run: the command's own path and method, then the test's answer for that command.
vi.mock("@jskit-ai/http-web/client/composables/useCommand", () => ({
  useCommand: (options) => ({
    run: async (context) => {
      const request = options.buildCommandOptions(null, { context });
      mocks.calls.push({ command: options.placementSource, ...request, context });
      return mocks.answers[options.placementSource]?.(context);
    }
  })
}));
vi.mock("@/composables/usePlannedRestart.js", () => ({
  usePlannedRestart: () => ({ active: ref(false), pausedLabel: ref("") })
}));

import { useVibe64OutputLaunch } from "../../src/composables/useVibe64OutputLaunch.js";

let app = null;

beforeEach(() => {
  vi.useFakeTimers();
  mocks.answers = {};
  mocks.calls = [];
});
afterEach(() => {
  app?.unmount();
  app = null;
  vi.useRealTimers();
});

function mount({ running = true, canClose = true, runGone = false } = {}) {
  const terminalIsRunning = ref(running);
  const outputs = {
    canLoadOutputs: ref(true),
    launchScopeKey: ref("scope-1"),
    // Not a ready Preview: that clears a start failure, which these tests read.
    previewState: ref("starting"),
    refresh: vi.fn(async () => {}),
    sessionId: ref("session-1"),
    sessionsApiPath: ref("/api/sessions"),
    status: ref({}),
    workspacePreparing: ref(false)
  };
  const outputTerminal = {
    activeOutputTarget: ref({ id: "app" }),
    activeOutputTargetId: ref("app"),
    activeTerminal: ref(null),
    applyLaunchTerminalSession: vi.fn(() => true),
    clearStaleLaunchTerminal: vi.fn(),
    connectLaunchTerminal: vi.fn(async () => true),
    terminal: { terminalMetadata: ref({}), terminalSessionId: ref("run-1") },
    terminalCanClose: ref(canClose),
    terminalCanStop: ref(true),
    terminalExpanded: ref(true),
    terminalIndicatorState: ref("running"),
    terminalIsRunning,
    terminalRunGone: ref(runGone)
  };
  let result;
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({
    setup() {
      result = useVibe64OutputLaunch({
        busy: false,
        embeddedPreview: false,
        outputs,
        outputTerminal,
        projectSlug: ref("demo")
      });
      return () => null;
    }
  });
  app.mount({});
  return { launch: result, outputs, outputTerminal, terminalIsRunning };
}

describe("stopTerminal", () => {
  it("asks the server to stop the run, reads again until it stops, and says it did", async () => {
    const stopped = { ok: true, id: "run-1", status: "closing" };
    mocks.answers["vibe64.output-target.stop"] = () => stopped;
    const { launch, outputs, outputTerminal, terminalIsRunning } = mount();
    // The run still shows as running for the first two reads that follow the stop.
    outputs.refresh.mockImplementation(async () => {
      if (outputs.refresh.mock.calls.length >= 3) terminalIsRunning.value = false;
    });

    const stopping = launch.stopTerminal();
    await vi.advanceTimersByTimeAsync(0);
    expect(launch.launchButtonsDisabled.value).toBe(true);
    await vi.advanceTimersByTimeAsync(300);
    await expect(stopping).resolves.toBe(true);

    expect(mocks.calls).toEqual([expect.objectContaining({
      command: "vibe64.output-target.stop",
      method: "POST",
      path: "/api/sessions/session-1/output-runs/run-1/stop"
    })]);
    expect(outputTerminal.applyLaunchTerminalSession).toHaveBeenCalledWith(stopped);
    expect(outputs.refresh).toHaveBeenCalledTimes(3);
    expect(launch.launchError.value).toBe("");
    expect(launch.launchButtonsDisabled.value).toBe(false);
  });

  it("says the run did not stop when it still runs after 50 reads, 100 ms apart", async () => {
    mocks.answers["vibe64.output-target.stop"] = () => ({ ok: true, id: "run-1", status: "running" });
    const { launch, outputs } = mount();

    const stopping = launch.stopTerminal();
    await vi.advanceTimersByTimeAsync(4999);
    // One read after the stop, then one for each 100 ms of waiting: still not done at 4.9 s.
    expect(outputs.refresh).toHaveBeenCalledTimes(50);
    await vi.advanceTimersByTimeAsync(1);
    await expect(stopping).resolves.toBe(false);
    expect(outputs.refresh).toHaveBeenCalledTimes(51);
    // The Stop was not refused: the run is still stopping, and the person is told so.
    expect(launch.launchError.value).toBe("The output is still stopping. Check again in a moment.");
  });

  it("drops the still-stopping notice once the run has stopped", async () => {
    mocks.answers["vibe64.output-target.stop"] = () => ({ ok: true, id: "run-1", status: "running" });
    const { launch, terminalIsRunning } = mount();
    const stopping = launch.stopTerminal();
    await vi.advanceTimersByTimeAsync(5000);
    await expect(stopping).resolves.toBe(false);
    expect(launch.launchError.value).toBe("The output is still stopping. Check again in a moment.");
    terminalIsRunning.value = false;
    await vi.advanceTimersByTimeAsync(0);
    expect(launch.launchError.value).toBe("");
  });

  it("shows the refusal, reads again and says it did not stop when the server refuses", async () => {
    mocks.answers["vibe64.output-target.stop"] = () => { throw new Error("The host is busy."); };
    const { launch, outputs, outputTerminal } = mount();
    await expect(launch.stopTerminal()).resolves.toBe(false);
    expect(launch.launchError.value).toBe("The host is busy.");
    expect(outputs.refresh).toHaveBeenCalledOnce();
    expect(outputTerminal.applyLaunchTerminalSession).not.toHaveBeenCalled();
    expect(launch.launchStarting.value).toBe(false);
  });

  it("falls back to a message when the refusal has none", async () => {
    mocks.answers["vibe64.output-target.stop"] = () => { throw new Error(""); };
    const { launch } = mount();
    await launch.stopTerminal();
    expect(launch.launchError.value).toBe("Preview could not be stopped.");
  });

  it("asks nothing when there is no run to stop", async () => {
    const { launch, outputTerminal } = mount();
    outputTerminal.terminal.terminalSessionId.value = "";
    await expect(launch.stopTerminal()).resolves.toBe(false);
    expect(mocks.calls).toEqual([]);
  });
});

describe("closeTerminal", () => {
  it("asks the server to close an ended run, clears it, reads again and says it closed", async () => {
    mocks.answers["vibe64.output-target.close"] = () => ({ ok: true });
    const { launch, outputs, outputTerminal } = mount({ running: false });
    await expect(launch.closeTerminal()).resolves.toBe(true);
    expect(mocks.calls).toEqual([expect.objectContaining({
      command: "vibe64.output-target.close",
      method: "DELETE",
      path: "/api/sessions/session-1/output-runs/run-1/terminal"
    })]);
    expect(outputTerminal.clearStaleLaunchTerminal).toHaveBeenCalledOnce();
    expect(outputTerminal.terminalExpanded.value).toBe(false);
    expect(outputs.refresh).toHaveBeenCalledOnce();
  });

  it("clears a run the server no longer has without asking the server", async () => {
    const { launch, outputs, outputTerminal } = mount({ running: false, runGone: true });
    await expect(launch.closeTerminal()).resolves.toBe(true);
    expect(mocks.calls).toEqual([]);
    expect(outputTerminal.clearStaleLaunchTerminal).toHaveBeenCalledOnce();
    expect(outputTerminal.terminalExpanded.value).toBe(false);
    expect(outputs.refresh).not.toHaveBeenCalled();
  });

  it("keeps the run and says it did not close when the server refuses", async () => {
    mocks.answers["vibe64.output-target.close"] = () => { throw new Error("Refused."); };
    const { launch, outputTerminal } = mount({ running: false });
    await expect(launch.closeTerminal()).resolves.toBe(false);
    expect(outputTerminal.clearStaleLaunchTerminal).not.toHaveBeenCalled();
    expect(outputTerminal.terminalExpanded.value).toBe(true);
    expect(launch.launchButtonsDisabled.value).toBe(false);
  });

  it("does nothing for a run that cannot be closed", async () => {
    const { launch, outputTerminal } = mount({ canClose: false });
    await expect(launch.closeTerminal()).resolves.toBe(false);
    expect(mocks.calls).toEqual([]);
    expect(outputTerminal.clearStaleLaunchTerminal).not.toHaveBeenCalled();
  });
});
