import { expect } from "@playwright/test";

async function expectNoHorizontalOverflow(page) {
  const metrics = await page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth
  }));

  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
}

async function expectSessionsRoute(page) {
  await expect(page.locator(".studio-ai-sessions").first()).toBeVisible();
}

async function showProjectPaneIfNeeded(page) {
  const projectRegion = page.getByRole("region", { name: "Project", exact: true }).first();
  const viewport = page.viewportSize();
  const mobilePane = !viewport || viewport.width <= 980;
  if (!mobilePane) {
    await expect(projectRegion).toBeVisible({ timeout: 8000 });
    return;
  }
  const showProject = page.getByRole("button", { name: "Show project", exact: true }).first();
  await expect(showProject).toBeVisible({ timeout: 8000 });
  await showProject.click();
  await expect(projectRegion).toBeVisible();
}

async function expectSessionHistoryRoute(page) {
  await expect(page.getByRole("heading", { level: 2, name: "Session history", exact: true })).toBeVisible();
}

export {
  expectNoHorizontalOverflow,
  expectSessionsRoute,
  showProjectPaneIfNeeded,
  expectSessionHistoryRoute
};
