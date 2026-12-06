import { expect, test } from "@playwright/test";
import { BASE_URL, DEVELOPMENT_PATH, directChatSessionId } from "./support/base-shell-data";
import { mockDirectChatSession } from "./support/base-shell-mocks";

// An open session left alone keeps its Colleague avatar and pulses animating, but only on the compositor: the main
// thread does no style recalculation, layout or other work for them frame after frame, so an idle Studio costs the
// laptop next to nothing.
const IDLE_MS = 5_000;
const MAX_IDLE_RECALC_STYLE_COUNT = 15;
const MAX_IDLE_LAYOUT_COUNT = 5;
const MAX_IDLE_TASK_SECONDS = 0.25;

type Metrics = Record<string, number>;

test.describe("an idle session keeps the main thread quiet", () => {
  test.use({ viewport: { width: 1280, height: 900 }, contextOptions: { reducedMotion: "no-preference" } });

  test("the avatar animates without restyling, relaying out or busying the main thread", async ({ page }) => {
    await mockDirectChatSession(page);
    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}?session=${directChatSessionId}`);
    await expect(page.locator(".merc-avatar:visible").first()).toBeVisible();
    await expect(page.locator(".studio-autopilot__composer-actions:visible").first()).toBeVisible();
    // jskit-test: fixed-wait - the page has no event for "done settling": its late requests, fonts and first entrance transitions end on their own, and the idle measurement must start after them
    await page.waitForTimeout(3_000);

    const running = await page.evaluate(() => document.getAnimations()
      .filter(animation => animation.playState === "running").length);
    expect(running, "the avatar and pulses keep animating").toBeGreaterThan(0);

    const cdp = await page.context().newCDPSession(page);
    try {
      await cdp.send("Performance.enable");
      const read = async (): Promise<Metrics> => Object.fromEntries(
        (await cdp.send("Performance.getMetrics")).metrics.map(({ name, value }) => [name, value]));
      const before = await read();
      // jskit-test: fixed-wait - the measurement is what the page does while nothing happens, so only time passing shows it
      await page.waitForTimeout(IDLE_MS);
      const after = await read();
      const delta = (name: string) => (after[name] ?? 0) - (before[name] ?? 0);
      const idle = {
        idleMs: IDLE_MS,
        runningAnimations: running,
        recalcStyleCount: delta("RecalcStyleCount"),
        recalcStyleSeconds: delta("RecalcStyleDuration"),
        layoutCount: delta("LayoutCount"),
        layoutSeconds: delta("LayoutDuration"),
        taskSeconds: delta("TaskDuration"),
        scriptSeconds: delta("ScriptDuration")
      };
      console.log(`IDLE_METRICS ${JSON.stringify(idle)}`);

      expect.soft(idle.recalcStyleCount, "style recalculations while idle").toBeLessThanOrEqual(MAX_IDLE_RECALC_STYLE_COUNT);
      expect.soft(idle.layoutCount, "layouts while idle").toBeLessThanOrEqual(MAX_IDLE_LAYOUT_COUNT);
      expect.soft(idle.taskSeconds, "main-thread task seconds while idle").toBeLessThanOrEqual(MAX_IDLE_TASK_SECONDS);
    } finally {
      await cdp.detach();
    }
  });
});
