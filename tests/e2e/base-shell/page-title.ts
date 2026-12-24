import { expect, test } from "@playwright/test";

import { BASE_URL } from "../support/base-shell-data";
import { suppressAiOnboarding } from "../support/suppressAiOnboarding";

// A page outside the project workspace (ShellLayout, such as Crashes) names itself in the bar as Material 3's small
// top app bar does: its title's text starts 16dp after what leads the bar, the L plate where a host shows one, else
// the bar's own edge.
test.describe("studio page title", { tag: "@base-shell" }, () => {
  for (const width of [390, 1280]) {
    test(`Crashes' title starts 16dp after the bar's leading edge at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await suppressAiOnboarding(page);
      await page.goto(`${BASE_URL}/app/crashes`);
      const title = page.locator("[data-testid=jskit-shell-app-bar] h1");
      await expect(title).toHaveText("Crashes");
      const gap = await title.evaluate((heading) => {
        const bar = heading.closest("[data-testid=jskit-shell-app-bar]")!;
        const plate = bar.querySelector(".studio-app-shell-layout__learning-plate");
        const leading = plate ? plate.getBoundingClientRect().right : bar.getBoundingClientRect().left;
        const text = document.createRange();
        text.selectNodeContents(heading);
        return text.getBoundingClientRect().left - leading;
      });
      // Exactly 16dp, give or take the subpixel a glyph's side bearing moves the text's own box.
      expect(Math.abs(gap - 16), `the title's text starts 16dp after the bar's leading edge, not ${gap}px`).toBeLessThanOrEqual(1);
    });
  }
});
