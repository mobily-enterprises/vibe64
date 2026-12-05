import { expect, test, type Page } from "@playwright/test";
import { DEVELOPMENT_PATH, directChatSessionId, directChatSessionPayload } from "./support/base-shell-data";
import { fulfillJson, routeApiEndpoint } from "./support/base-shell/http";
import { assistantStatusServer } from "./support/assistant-status-server";
import { endTurn, expectPhase, quietWorld, taskIdOf, taskWindow } from "./support/ai-task-world";

type StatusServer = Awaited<ReturnType<typeof assistantStatusServer>>;

// A session whose archive stopped after saving its recovery and removing its files: it stays closed, has no AI of
// its own, and its Fix it with AI runs as a task of another open session (the fixture's real one), whose window
// opens with the archive's error. Once the fix is proved, Retry archive finishes it.
const CLOSED_ID = "2026-12-05_09-00-00";
const ERROR = "ENOSPC: no space left on device, write";
const operation = { status: "failed", phase: "source", code: "ENOSPC", error: ERROR, sourceRemoved: true, startedAt: "2026-12-05T09:00:00.000Z" };
const closedSession = {
  ...directChatSessionPayload,
  sessionId: CLOSED_ID,
  sessionName: "Archive stopped",
  metadata: { ...directChatSessionPayload.metadata, session_archive_operation: JSON.stringify(operation), session_closing_reason: "archived" }
};

/** The closed session beside the fixture's open one; `world.archived` once Retry archive has finished it. */
async function stoppedArchiveWorld(page: Page, server: StatusServer, { otherSession = true } = {}) {
  await quietWorld(page, server);
  const world = { archived: false, archiveRequests: 0 };
  server.aiTasks.archiveProblem = {
    operation,
    state: { closing: true, closingChats: 0, sourcePath: "", sourcePresent: false, status: "active", temporaryFolder: "",
      unfinishedRenewal: false, workspaceSetupRunning: false },
    disk: { freeBytes: 0, places: [], recovery: { source_recovery_saved: "yes" }, sessionRoot: "", temporaryLeftover: "" }
  };
  server.aiTasks.archiveObstacle = "The disk of the session records has 0 MB free.";
  // Registered after quietWorld's, so it answers first; anything else falls back to it.
  await routeApiEndpoint(page, "/vibe64/sessions", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (/\/(?:temporary-conversations|ai-tasks)(?:[/?]|$)/u.test(url.pathname)) return route.fallback();
    if (url.pathname.includes(`/sessions/${CLOSED_ID}`)) {
      if (request.method() === "POST" && url.pathname.endsWith("/archive")) {
        world.archiveRequests += 1;
        world.archived = true;
        await fulfillJson(route, { ...closedSession, ok: true, status: "archived", metadata: {} });
        return;
      }
      if (url.pathname.endsWith("/assistant-access")) {
        await fulfillJson(route, { ok: true, available: true, canUse: true, purposes: { senior: { available: true }, fix: { available: true } } });
        return;
      }
      await fulfillJson(route, url.pathname.endsWith(CLOSED_ID) ? closedSession : { ok: true });
      return;
    }
    if (request.method() === "GET" && /\/vibe64\/sessions\/?$/u.test(url.pathname)) {
      const sessions = [...otherSession ? [directChatSessionPayload] : [], ...world.archived ? [] : [closedSession]];
      await fulfillJson(route, { creation: { canCreate: true, mode: "direct" }, limits: { openSessionCount: sessions.length }, ok: true, sessions });
      return;
    }
    return route.fallback();
  }, { prefix: true });
  return world;
}

const notice = (page: Page) => page.locator("[data-vibe64-archive-problem]").filter({ visible: true }).first();

test.describe("a stopped archive that keeps its session closed", () => {
  const shared = {} as { server: StatusServer };
  test.beforeEach(async () => {
    shared.server = await assistantStatusServer({ temporaryEngineId: "codex" });
    shared.server.temporary!.captured.nativeTurn = () => ({ status: "inProgress" });
  });
  test.afterEach(async ({ page }) => {
    try {
      if (!page.isClosed()) await page.close();
    } finally {
      await shared.server.close();
    }
  });

  test("Fix it with AI opens in the other session with the error, and Retry archive finishes it", async ({ page }) => {
    const world = await stoppedArchiveWorld(page, shared.server);
    await page.goto(`${shared.server.url}${DEVELOPMENT_PATH}?session=${CLOSED_ID}`);
    await expect(notice(page)).toContainText("Archiving this session stopped");
    await expect(notice(page)).toContainText(ERROR);
    await expect(notice(page)).toContainText("removed its files");

    await notice(page).locator("[data-vibe64-archive-fix-elsewhere]").click();
    const window = taskWindow(page);
    await expect(window).toBeVisible();
    await expect(window.getByText(ERROR).first()).toBeVisible();
    // The other session is the one selected: its tab is the active one.
    await expect(page.locator(`.studio-ai-sessions__tab[data-vibe64-session-id="${directChatSessionId}"]`).filter({ visible: true }))
      .toHaveClass(/studio-ai-sessions__tab--active/u);
    const taskId = taskIdOf(page);
    expect(taskId).not.toBe("");

    // The AI frees the space; Vibe64's check then finds nothing in the way.
    shared.server.aiTasks.archiveObstacle = "";
    await endTurn(shared.server, taskId, "complete", "Freed space in Vibe64's own throwaway folders.");
    await expectPhase(page, "done");
    await expect(window.getByText("Nothing stops the archive now. Choose Retry archive to finish it.")).toBeVisible();
    await window.locator("[data-vibe64-ai-task-close]").click();
    await expect(window).toHaveCount(0);

    await page.locator(`.studio-ai-sessions__tab[data-vibe64-session-id="${CLOSED_ID}"]`).filter({ visible: true }).click();
    await notice(page).locator("[data-vibe64-archive-retry]").click();
    await expect.poll(() => world.archiveRequests).toBe(1);
    await expect(page.locator(`.studio-ai-sessions__tab[data-vibe64-session-id="${CLOSED_ID}"]`)).toHaveCount(0);
  });

  test("with no other open session, Fix it with AI says to start one first", async ({ page }) => {
    await stoppedArchiveWorld(page, shared.server, { otherSession: false });
    await page.goto(`${shared.server.url}${DEVELOPMENT_PATH}?session=${CLOSED_ID}`);
    await notice(page).locator("[data-vibe64-archive-fix-elsewhere]").click();
    await expect(notice(page).locator("[data-vibe64-archive-fix-error]")).toContainText("Start one with New session");
    await expect(taskWindow(page)).toHaveCount(0);
  });
});
