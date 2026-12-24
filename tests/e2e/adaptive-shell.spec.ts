import { expect, test, type Locator } from "@playwright/test";
import { openMenu } from "./support/settled-ui";
import { DASHBOARD_PATH, DEVELOPMENT_PATH, viewports } from "./support/base-shell-data";
import { expectNoHorizontalOverflow, expectSessionHistoryRoute, showProjectPaneIfNeeded } from "./support/base-shell-assertions";
import { mockDirectChatSession, mockSessionHistoryArchives } from "./support/base-shell-mocks";

for (const viewport of viewports) {
  test(`${viewport.name} project navigation remains reachable without horizontal overflow`, async ({ page }) => {
    await mockSessionHistoryArchives(page, []);
    await page.setViewportSize(viewport);
    await page.goto(DEVELOPMENT_PATH);
    await showProjectPaneIfNeeded(page);
    await (viewport.width <= 980
      ? page.getByRole("button", { name: "Go to dashboard", exact: true })
      : page.getByRole("tab", { name: "Dashboard", exact: true })).click();
    if (viewport.width <= 760) {
      await page.getByRole("combobox", { name: "Dashboard section", exact: true }).press("ArrowDown");
      await openMenu(page).getByRole("option", { name: "Session History", exact: true }).click();
    } else {
      const navigation = page.getByRole("navigation", { name: "Dashboard sections" });
      await expect(navigation).toBeVisible();
      await navigation.getByRole("link", { name: "Session History", exact: true }).click();
    }
    await expect(page).toHaveURL(new RegExp(`${DASHBOARD_PATH}/history$`, "u"));
    await expectSessionHistoryRoute(page);
    await expectNoHorizontalOverflow(page);
    await (viewport.width <= 980
      ? page.getByRole("button", { name: "Go to preview", exact: true })
      : page.getByRole("tab", { name: "Preview", exact: true })).click();
    await expect(page).toHaveURL(new RegExp(`${DEVELOPMENT_PATH}$`, "u"));
    await expectNoHorizontalOverflow(page);
  });
}

// On a phone or tablet (980 px and narrower) a session shows one pane at a time, across the whole width: the chat, with
// the project pane hidden, until Show project swaps them.
for (const viewport of viewports.filter(({ width }) => width <= 980)) {
  test(`${viewport.name} session shows the chat or the project, one pane across the whole width`, async ({ page }) => {
    await mockDirectChatSession(page);
    await page.setViewportSize(viewport);
    await page.goto(DEVELOPMENT_PATH);
    const session = page.locator(".studio-autopilot").first();
    const chat = session.getByRole("region", { name: "Session chat", exact: true, includeHidden: true });
    const project = session.getByRole("region", { name: "Project", exact: true, includeHidden: true });
    const expectOnlyPane = async (shown: Locator, hidden: Locator) => {
      await expect(shown).toBeVisible();
      await expect(hidden).toBeHidden();
      await expect.poll(async () => {
        const [whole, pane] = await Promise.all([session.boundingBox(), shown.boundingBox()]);
        return Math.abs(whole!.width - pane!.width);
      }).toBeLessThanOrEqual(1);
    };
    await expectOnlyPane(chat, project);
    await page.getByRole("button", { name: "Show project", exact: true }).click();
    await expectOnlyPane(project, chat);
    await page.getByRole("button", { name: "Show chat", exact: true }).click();
    await expectOnlyPane(chat, project);
  });
}
