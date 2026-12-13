import { expect, test } from "@playwright/test";
import { DEVELOPMENT_PATH, WORKSPACE_SLUG, directChatSessionId } from "./support/base-shell-data";
import { mockDirectChatSession } from "./support/base-shell-mocks";
import { fulfillJson, routeApiEndpoint } from "./support/base-shell/http";

// Lending this browser, in the local editor: the session's top bar offers Lend my browser with the lengths the
// editor's lender policy gives, and the account settings have Your browser, with the extension's download and the
// asking switch. The session is the shell's mock, so its loan status is answered here in the server's shape; the site
// lists and the current loan are the editor's own answers. Nothing is lent: no extension is in this browser.
const SHOTS = "test-results/browser-loan";

for (const viewport of [{ name: "desktop", width: 1280, height: 720 }, { name: "phone", width: 390, height: 844 }]) {
  test.describe(viewport.name, () => {
    const phone = viewport.name === "phone";
    test.use({ viewport: { width: viewport.width, height: viewport.height }, hasTouch: phone, isMobile: phone });

    test("a session's top bar lends this browser, and the account settings have Your browser", async ({ page }) => {
      await mockDirectChatSession(page);
      const statusReads: string[] = [];
      await routeApiEndpoint(page, `/vibe64/projects/${WORKSPACE_SLUG}/browser-loan`, async (route) => {
        expect(route.request().method()).toBe("GET");
        statusReads.push(new URL(route.request().url()).searchParams.get("sessionId") || "");
        await fulfillJson(route, {
          active: false, lentByName: "", endsAt: null, connected: false, lastCommand: null,
          canLend: true, durations: [15, 30, 60, "until-stopped"], elsewhere: null, lastEnd: null
        });
      });

      await page.goto(`${DEVELOPMENT_PATH}?session=${encodeURIComponent(directChatSessionId)}`);
      const lend = page.getByRole("button", { name: "Lend my browser" });
      await expect(lend).toBeVisible({ timeout: 15_000 });
      expect(statusReads).toContain(directChatSessionId);

      await lend.click();
      const dialog = page.getByRole("dialog").filter({ hasText: "To this session's AI, for a while." });
      await expect(dialog).toBeVisible();
      for (const length of ["15 min", "30 min", "60 min", "Until I stop it"]) {
        await expect(dialog.getByRole("radio", { name: length, exact: true })).toBeVisible();
      }
      await expect(dialog.getByRole("button", { name: "Lend for 30 minutes" })).toBeEnabled();
      await expect(dialog.getByRole("radio", { name: "30 min", exact: true })).toBeChecked();
      await dialog.getByRole("radio", { name: "Until I stop it", exact: true }).click();
      await expect(dialog.getByRole("radio", { name: "Until I stop it", exact: true })).toBeChecked();
      await expect(dialog.getByRole("button", { name: "Lend until I stop it" })).toBeEnabled();
      await expect(dialog).toContainText("The loan ends when you press Stop");
      // Every length reads in full: no label is cut short.
      const clipped = await dialog.locator(".v-btn-toggle .v-btn__content").evaluateAll((labels) => labels
        .filter((label) => label.scrollWidth > label.clientWidth + 1).map((label) => label.textContent?.trim()));
      expect(clipped).toEqual([]);
      await page.screenshot({ path: `${SHOTS}/lend-dialog-${viewport.name}.png` });
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(dialog).toBeHidden();

      await page.getByRole("button", { name: "Account menu" }).click();
      await page.getByRole("menuitem", { name: /Account settings/u }).or(page.getByText("Account settings", { exact: true })).first().click();
      await page.getByRole("tab", { name: "Your browser" }).click();
      const settings = page.getByRole("region", { name: "Your browser" });
      await expect(settings.getByRole("link", { name: "Download the extension" })).toHaveAttribute("href", "/api/vibe64/browser-extension.zip");
      const asking = settings.getByRole("switch", { name: "Ask me before the AI opens a new site" })
        .or(settings.getByRole("checkbox", { name: "Ask me before the AI opens a new site" }));
      await expect(asking).toBeChecked();
      await expect(settings).toContainText("Your browser is not lent to any session.");
      await page.screenshot({ path: `${SHOTS}/your-browser-tab-${viewport.name}.png` });
      await asking.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${SHOTS}/your-browser-sites-${viewport.name}.png` });
    });
  });
}
