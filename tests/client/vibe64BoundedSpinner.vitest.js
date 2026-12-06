import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref } from "vue";
import { useVibe64BoundedSpinner } from "../../src/composables/useVibe64BoundedSpinner.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("bounded spinner", () => {
  it("spins for the first ten seconds of the work, then holds still until it starts again", async () => {
    vi.useFakeTimers();
    const working = ref(false);
    const scope = effectScope();
    const spinning = scope.run(() => useVibe64BoundedSpinner(() => working.value));
    expect(spinning.value).toBe(false);

    working.value = true;
    await nextTick();
    expect(spinning.value).toBe(true);
    vi.advanceTimersByTime(9_999);
    expect(spinning.value).toBe(true);
    vi.advanceTimersByTime(1);
    expect(spinning.value).toBe(false);

    working.value = false;
    await nextTick();
    expect(spinning.value).toBe(false);
    working.value = true;
    await nextTick();
    expect(spinning.value).toBe(true);

    scope.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("starts spinning at once for work already in progress", () => {
    vi.useFakeTimers();
    const scope = effectScope();
    const spinning = scope.run(() => useVibe64BoundedSpinner(() => true, { ms: 50 }));
    expect(spinning.value).toBe(true);
    vi.advanceTimersByTime(50);
    expect(spinning.value).toBe(false);
    scope.stop();
  });

  it("bounds the session dashboard's Reconnect spinner and then shows a still icon", () => {
    const activity = readFileSync(new URL(
      "../../src/components/studio/vibe64-session/Vibe64AutopilotActivity.vue",
      import.meta.url
    ), "utf8");
    expect(activity).toContain("const reconnectSpinning = useVibe64BoundedSpinner(() => props.agentConnectionStatus === \"reconnecting\");");
    expect(activity).toContain(":loading=\"reconnectSpinning\"");
    expect(activity).toContain(
      ":prepend-icon=\"props.agentConnectionStatus === 'reconnecting' && !reconnectSpinning ? '$update' : undefined\""
    );
    expect(activity).not.toContain(":loading=\"props.agentConnectionStatus === 'reconnecting'\"");
  });
});
