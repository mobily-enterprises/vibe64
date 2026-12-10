import { expect, test, type Page } from "@playwright/test";
import { VIBE64_SESSION_PRESENCE_DEBOUNCE_MS } from "@local/vibe64-runtime/shared";
import { temporaryConversationId } from "@local/vibe64-sessions/shared/conversation";
import { DASHBOARD_PATH, WORKSPACE_SLUG } from "./support/base-shell-data";
import { assistantStatusServer, relayConversation } from "./support/assistant-status-server";
import { quietWorld, taskWindow } from "./support/ai-task-world";
import { suppressAiOnboarding } from "./support/suppressAiOnboarding";

// How long a typing heartbeat shows on the other tab, on that tab's clock.
const TYPING_MS = 3_000;
// How far ahead of both tabs' clocks the clock stops before a keystroke: pausing at a moment already past is refused.
const PAUSE_MARGIN_MS = 5_000;
// The test moves the pages' clock through four pauses and typing debounces instead of sleeping through them, so that
// clock runs this far ahead of the server's real-time pings.
const CLOCK_AHEAD_MS = 4 * (PAUSE_MARGIN_MS + VIBE64_SESSION_PRESENCE_DEBOUNCE_MS);

for (const engineId of ["codex", "opencode"]) {
  test(`${engineId} typing in an AI task's chat reaches the other tabs and stays in that task`, async ({ browser }, info) => {
    const server = await assistantStatusServer({ temporaryEngineId: engineId });
    server.temporary!.captured.nativeTurn = () => ({ status: "inProgress" });
    Object.assign(server.state.session, { assistantSelection: { engineId } });
    const context = await browser.newContext();
    // Both tabs keep the presence debounce and expiry on this one clock, which the test moves.
    await context.clock.install();
    // AI onboarding would otherwise cover the window in this fixture.
    await suppressAiOnboarding(context);
    const pages = await Promise.all([context.newPage(), context.newPage()]);
    const presence: Record<string, unknown>[] = [];
    const pageErrors: string[] = [];
    const composer = (page: Page) => taskWindow(page).getByRole("textbox", { name: "Message the AI" });
    const typing = (page: Page) => taskWindow(page).locator("[data-assistant-composer-support]").filter({ hasText: "John is typing…" });
    try {
      const { task } = await server.aiTasks.start("colleague", { message: "Look at the failing build." });
      // Typing shows once the AI's turn has ended: while it works, the chat says so instead.
      const { captured } = server.temporary!;
      // The server starts the turn within a second; the poll looks every 100 ms rather than backing off to a second.
      await expect.poll(() => [captured.temporaryTurns.length, captured.startedTurns], { intervals: [100] }).toEqual([1, 1]);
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
        // This relay takes the page's live connection over from quietWorld's, so its pings allow for the clock this
        // test moves ahead.
        (await relayConversation(page, server)).allowClockAhead(CLOCK_AHEAD_MS);
        await page.route("**/presence", async (route) => {
          const body = route.request().postDataJSON();
          presence.push(body);
          // The heartbeat is timed on the page's clock, which runs ahead of Node's once the test moves it.
          const now = await page.evaluate(() => Date.now());
          // The tab has its answer before the other tab shows the typing, so its next keystroke starts a new debounce.
          await route.fulfill({ json: { ok: true } });
          server.presence({
            ...body,
            actorId: `member-${index}`, displayName: index === 0 ? "John" : "Mary",
            projectSlug: WORKSPACE_SLUG, sessionId: server.state.session.sessionId,
            updatedAt: new Date(now).toISOString(), expiresAt: new Date(now + TYPING_MS).toISOString()
          });
        });
        await openChat(page);
      }));

      const [writer, reader] = pages;
      // Typing reaches the other tab one debounce after the keystroke, never sooner: the clock stops before the
      // keystroke and only the test moves it through that wait, so nothing has been sent halfway through it however
      // long the machine takes. The clock can only stop at a moment still ahead of both tabs' clocks.
      const type = async (text: string) => {
        const now = Math.max(...await Promise.all(pages.map((page) => page.evaluate(() => Date.now()))));
        await context.clock.pauseAt(now + PAUSE_MARGIN_MS);
        const sent = presence.length;
        await composer(writer).fill(text);
        await context.clock.runFor(VIBE64_SESSION_PRESENCE_DEBOUNCE_MS / 2);
        expect(presence).toHaveLength(sent);
        // Nothing the moved clock ran took the writer out of the composer, which would drop the typing.
        await expect(composer(writer)).toBeFocused();
        await context.clock.runFor(VIBE64_SESSION_PRESENCE_DEBOUNCE_MS / 2);
        await expect.poll(() => presence.length).toBe(sent + 1);
        // Page loads and the rest of each tab's work run on the clock again.
        await context.clock.resume();
      };
      for (const width of [390, 960, 1600]) {
        await reader.setViewportSize({ width, height: 900 });
        await type(`Question at ${width}px`);
        await expect(typing(reader)).toBeVisible();
        await expect(typing(writer)).toHaveCount(0);
        await reader.screenshot({ path: info.outputPath(`typing-${width}.png`) });
        expect(await reader.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      }

      // Hiding the window leaves nothing about the task's typing on the page.
      await taskWindow(reader).getByRole("button", { name: "Hide", exact: true }).click();
      await expect(taskWindow(reader)).toHaveCount(0);
      await expect(reader.getByText("John is typing…", { exact: true })).toHaveCount(0);

      // Coming back receives the next heartbeat, without copying draft text.
      await openChat(reader);
      await type("Ready to send");
      await expect(typing(reader)).toBeVisible();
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
      await context.close();
      await server.close();
    }
  });
}
