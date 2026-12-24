// An idle outputs status that shows no target yet is read again a few times: the first after 1.2 s, then every 3 s, six
// reads in all, and the count starts over for a new scope or once a target shows.
import { createRenderer, nextTick, ref } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVibe64OutputAutoStart } from "../../src/composables/useVibe64OutputAutoStart.js";

let app = null;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", {
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (timer) => clearTimeout(timer)
  });
});
afterEach(() => {
  app?.unmount();
  app = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function mount() {
  const isLoading = ref(false);
  const outputTargets = ref([]);
  const launchScopeKey = ref("scope-1");
  // The real refetch is a load: the resource is loading, then idle again.
  const refresh = vi.fn(async () => {
    isLoading.value = true;
    await nextTick();
    isLoading.value = false;
  });
  const outputs = {
    canLoadOutputs: ref(true),
    launchScopeKey,
    launchStatusLoadError: ref(""),
    outputTargets,
    outputTargetsResource: { isLoading },
    previewState: ref("idle"),
    previewStoppedIntent: ref(false),
    refresh,
    sessionId: ref("session-1"),
    sessionRevision: ref(1),
    terminalDisplayed: ref(false)
  };
  const launch = {
    autoStartKey: ref(""),
    operationBusy: ref(false),
    resourceAdmissionId: ref(""),
    run: vi.fn(async () => false)
  };
  let result;
  const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {}, parentNode() {}, nextSibling() {} });
  app = renderer.createApp({
    setup() {
      result = useVibe64OutputAutoStart({
        autoStartManagedPreview: true,
        autoStartTargetId: "",
        busy: false,
        launch,
        outputs,
        outputTerminal: { terminalVisible: ref(false) },
        previewDisplayed: true,
        projectSlug: ref("demo")
      });
      return () => null;
    }
  });
  app.mount({});
  return { ...result, isLoading, launch, launchScopeKey, outputTargets, outputs, refresh };
}

const advance = (milliseconds) => vi.advanceTimersByTimeAsync(milliseconds);

describe("idle status recovery", () => {
  it("reads again after 1.2 s, then every 3 s, six times in all, and then stops", async () => {
    const view = mount();
    await advance(1199);
    expect(view.refresh).not.toHaveBeenCalled();
    await advance(1);
    expect(view.refresh).toHaveBeenCalledTimes(1);
    expect(view.refresh).toHaveBeenLastCalledWith({ scopeKey: "scope-1" });

    for (let reads = 2; reads <= 6; reads += 1) {
      await advance(2999);
      expect(view.refresh).toHaveBeenCalledTimes(reads - 1);
      await advance(1);
      expect(view.refresh).toHaveBeenCalledTimes(reads);
    }
    expect(view.launchStatusIdleRecoveryExhausted.value).toBe(true);

    await advance(60_000);
    expect(view.refresh).toHaveBeenCalledTimes(6);
  });

  it("is not exhausted before its sixth read", async () => {
    const view = mount();
    await advance(1200 + 4 * 3000);
    expect(view.refresh).toHaveBeenCalledTimes(5);
    expect(view.launchStatusIdleRecoveryExhausted.value).toBe(false);
  });

  it("starts the count again, from the first delay, for a new scope", async () => {
    const view = mount();
    await advance(1200 + 5 * 3000);
    expect(view.launchStatusIdleRecoveryExhausted.value).toBe(true);
    view.refresh.mockClear();

    // The new scope loads its outputs, and shows no target either.
    view.launchScopeKey.value = "scope-2";
    view.isLoading.value = true;
    await nextTick();
    view.isLoading.value = false;
    await nextTick();
    expect(view.launchStatusIdleRecoveryExhausted.value).toBe(false);
    await advance(1199);
    expect(view.refresh).not.toHaveBeenCalled();
    await advance(1);
    expect(view.refresh).toHaveBeenCalledTimes(1);
    expect(view.refresh).toHaveBeenLastCalledWith({ scopeKey: "scope-2" });
  });

  it("stops, and starts over, once a target shows", async () => {
    const view = mount();
    await advance(1200);
    expect(view.refresh).toHaveBeenCalledTimes(1);
    view.outputTargets.value = [{ id: "app", available: true, presentation: { kind: "web" } }];
    await nextTick();
    await advance(60_000);
    expect(view.refresh).toHaveBeenCalledTimes(1);
    expect(view.launchStatusIdleRecoveryExhausted.value).toBe(false);
  });

  it("reads nothing again when the status failed to load", async () => {
    const view = mount();
    view.outputs.launchStatusLoadError.value = "Outputs unavailable.";
    await nextTick();
    await advance(60_000);
    expect(view.refresh).not.toHaveBeenCalled();
  });

  it("reads nothing again when the Preview is not idle", async () => {
    const view = mount();
    view.outputs.previewState.value = "starting";
    await nextTick();
    await advance(60_000);
    expect(view.refresh).not.toHaveBeenCalled();
  });
});
