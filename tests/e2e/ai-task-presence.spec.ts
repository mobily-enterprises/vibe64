import { expect, test, type Page } from "@playwright/test";
import { temporaryConversationId } from "@local/vibe64-sessions/shared/conversation";
import { DASHBOARD_PATH, WORKSPACE_SLUG } from "./support/base-shell-data";
import { assistantStatusServer } from "./support/assistant-status-server";
import { quietWorld, taskWindow } from "./support/ai-task-world";
import { poll } from "./support/poll";
import { suppressAiOnboarding } from "./support/suppressAiOnboarding";
import { typingPresence } from "./support/typing-presence";

for (const engineId of ["codex", "opencode"]) {
  test(`${engineId} typing in an AI task's chat reaches the other tabs and stays in that task`, async ({ browser }, info) => {
    const server = await assistantStatusServer({ temporaryEngineId: engineId });
    server.temporary!.captured.nativeTurn = () => ({ status: "inProgress" });
    Object.assign(server.state.session, { assistantSelection: { engineId } });
    const context = await browser.newContext();
    // Both tabs keep the presence debounce and expiry on this one clock, which the test moves.
    const typingTabs = await typingPresence(context, server, { keystrokes: 4 });
    // AI onboarding would otherwise cover the window in this fixture.
    await suppressAiOnboarding(context);
    const pages = await Promise.all([context.newPage(), context.newPage()]);
    const { presence } = typingTabs;
    const pageErrors: string[] = [];
    const composer = (page: Page) => taskWindow(page).getByRole("textbox", { name: "Message the AI" });
    const typing = (page: Page) => taskWindow(page).locator("[data-assistant-composer-support]").filter({ hasText: "John is typing…" });
    try {
      const { task } = await server.aiTasks.start("colleague", { message: "Look at the failing build." });
      // Typing shows once the AI's turn has ended: while it works, the chat says so instead.
      const { captured } = server.temporary!;
      await poll(() => [captured.temporaryTurns.length, captured.startedTurns]).toEqual([1, 1]);
      await server.temporary!.endNativeTurn(task.id, { text: "The build fails in lint.", message: "The build fails in lint." });
      await server.aiTasks.settled();
      const openChat = async (page: Page) => {
        await page.goto(`${server.url}${DASHBOARD_PATH}/repository?aiTask=${encodeURIComponent(task.id)}`);
        // The window gives its title focus once it has opened, two frames after it shows. A composer typed into before
        // then loses focus to the title, and leaving the composer drops the typing not yet sent.
        await expect(taskWindow(page).locator(".ai-task__heading h2")).toBeFocused();
        await taskWindow(page).getByRole("tab", { name: "Chat" }).click();
        await expect(composer(page)).toBeVisible();
      };
      await Promise.all(pages.map(async (page, index) => {
        page.on("pageerror", (error) => pageErrors.push(error.message));
        await quietWorld(page, server);
        // Its relay takes the page's live connection over from quietWorld's.
        await typingTabs.join(page, index);
        await openChat(page);
      }));

      const [writer, reader] = pages;
      // Each check of a heartbeat runs while it shows: its expiry waits for the clock, which stays stopped meanwhile.
      const type = (text: string, whileShown?: () => Promise<unknown>) => typingTabs.type(composer(writer), text, whileShown);
      for (const width of [390, 960, 1600]) {
        await reader.setViewportSize({ width, height: 900 });
        await type(`Question at ${width}px`, async () => {
          await expect(typing(reader)).toBeVisible();
          await expect(typing(writer)).toHaveCount(0);
          await reader.screenshot({ path: info.outputPath(`typing-${width}.png`) });
          expect(await reader.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        });
      }

      // Hiding the window leaves nothing about the task's typing on the page.
      await taskWindow(reader).getByRole("button", { name: "Hide", exact: true }).click();
      await expect(taskWindow(reader)).toHaveCount(0);
      await expect(reader.getByText("John is typing…", { exact: true })).toHaveCount(0);

      // Coming back receives the next heartbeat, without copying draft text.
      await openChat(reader);
      await type("Ready to send", () => expect(typing(reader)).toBeVisible());
      await taskWindow(writer).getByRole("button", { name: /^(Send message|Steer assistant)$/ }).click();
      await expect(typing(reader)).toHaveCount(0);
      // Typing presence expires by itself; the client sends no "stopped typing" request.
      expect(presence.some((entry) => entry.conversationId === task.id && entry.typing === true)).toBe(true);
      expect(presence.every((entry) => !Object.hasOwn(entry, "draft"))).toBe(true);
      expect(pageErrors).toEqual([]);
      const id = temporaryConversationId({ projectSlug: WORKSPACE_SLUG, sessionId: server.state.session.sessionId, conversationId: task.id });
      const canonical = `/api/assistant/app/conversations/${encodeURIComponent(id)}`;
      expect(server.state.requests.filter(request => request === `POST ${canonical}/messages`)).toHaveLength(1);
      expect(server.state.subscriptions).toContain(id);
    } finally {
      // Past its timeout, Playwright has already closed the test's contexts: closing this one again would fail, and its
      // error would replace the one that says where the test stopped.
      try { if (info.status !== "timedOut") await context.close(); }
      finally { await server.close(); }
    }
  });
}
