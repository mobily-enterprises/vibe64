import { effectScope, shallowRef } from "vue";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlannedRestart, usePlannedRestartWatch } from "../../src/composables/usePlannedRestart.js";
import { plannedRestartHeadline } from "../../src/lib/vibe64PlannedRestartPresentation.js";

// The page's one read of the host's planned restart, answered here with the test's notice; `reads` counts every read
// the page asks for after the first.
const page = vi.hoisted(() => ({ data: null, reads: 0 }));

vi.mock("@jskit-ai/http-web/client/composables/useEndpointResource", async (importOriginal) => ({
  ...(await importOriginal()),
  useEndpointResource: () => ({
    data: page.data,
    reload: () => {
      page.reads += 1;
    }
  })
}));

vi.mock("@jskit-ai/realtime/client/composables/useRealtimeEvent", async (importOriginal) => ({
  ...(await importOriginal()),
  useRealtimeSocket: () => ({ on() {}, off() {} })
}));

// Times in the viewer's own zone, whatever zone the test runs in.
const at = (hours, minutes, seconds = 0) => new Date(2026, 10, 26, hours, minutes, seconds);

describe("the page's planned restart as its time comes", () => {
  let scope = null;

  beforeEach(() => {
    vi.useFakeTimers({ now: at(7, 39, 58) });
  });

  afterEach(() => {
    scope?.stop();
    scope = null;
    vi.useRealTimers();
  });

  // During a host's planned restart the banner said "This workspace restarts at 11:27 (now)" for 3 minutes past 11:27,
  // while the notice stayed in force until its expiry (29 Nov 2026).
  it("turns the banner and the paused controls to restarting now on the page's own clock, with no new read", () => {
    const active = { id: "restart-a", restartAt: at(7, 40).toISOString(), expiresAt: at(7, 43).toISOString(), reason: "Platform update" };
    page.data = shallowRef({ ok: true, active, restarted: null });
    scope = effectScope();
    const restart = scope.run(() => {
      usePlannedRestartWatch();
      return usePlannedRestart();
    });
    // The banner's sentence, as Vibe64PlannedRestartBanner.vue makes it.
    const headline = () => plannedRestartHeadline(restart.notice.value, restart.now.value);

    expect(headline()).toMatch(/^This workspace restarts at 07:40 \(in under a minute\): Platform update\. /u);
    expect(restart.pausedLabel.value).toBe("Paused until 07:40: this workspace restarts then");

    vi.advanceTimersByTime(2_000);
    expect(restart.active.value).toBe(true);
    expect(headline()).toBe("This workspace is restarting now: Platform update. It will be back in a moment. Save, " +
      "Update, Preview starts and deploys stay paused until then, and the AI picks up where it left off.");
    expect(restart.pausedLabel.value).toBe("Paused: this workspace is restarting now");

    vi.advanceTimersByTime(3 * 60_000 - 1_000);
    expect(headline()).toMatch(/^This workspace is restarting now: /u);
    vi.advanceTimersByTime(1_000);
    expect(restart.active.value).toBe(false);
    expect(restart.pausedLabel.value).toBe("");

    // The page's one clock moved it all: no read since the first, and no other timer.
    expect(page.reads).toBe(0);
    expect(vi.getTimerCount()).toBe(1);
  });
});
