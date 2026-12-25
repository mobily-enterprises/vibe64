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

// A Dashboard page's own address (under the project's /dashboard/), not the Dashboard's bare base.
function dashboardPageAddress(address) {
  return /^\/app\/project\/[^/]+\/dashboard\/[^/?#]/u.test(new URL(address).pathname);
}

// Called right after the page loaded its address. A phone or tablet shows one pane: it opens a Dashboard page's address
// on the project side (the chat behind Show chat), and the project's own address on the chat (the project behind Show
// project).
async function showProjectPaneIfNeeded(page) {
  const projectRegion = page.getByRole("region", { name: "Project", exact: true }).first();
  const viewport = page.viewportSize();
  const mobilePane = !viewport || viewport.width <= 980;
  if (!mobilePane) {
    await expect(projectRegion).toBeVisible({ timeout: 8000 });
    return;
  }
  if (dashboardPageAddress(page.url())) {
    await expect(page.getByRole("button", { name: "Show chat", exact: true }).first()).toBeVisible({ timeout: 8000 });
  } else {
    const showProject = page.getByRole("button", { name: "Show project", exact: true }).first();
    await expect(showProject).toBeVisible({ timeout: 8000 });
    await showProject.click();
  }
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
