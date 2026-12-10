import { expect, test, type Page } from "@playwright/test";
import { VIBE64_SESSION_PRESENCE_DEBOUNCE_MS } from "@local/vibe64-runtime/shared";
import { temporaryConversationId } from "@local/vibe64-sessions/shared/conversation";
import { DASHBOARD_PATH, WORKSPACE_SLUG } from "./support/base-shell-data";
import { assistantStatusServer, relayConversation } from "./support/assistant-status-server";
import { suppressAiOnboarding } from "./support/suppressAiOnboarding";

// How long a typing heartbeat shows on the other tab, on that tab's clock.
const TYPING_MS = 3_000;
// How far ahead of both tabs' clocks the clock stops before a keystroke: pausing at a moment already past is refused.
const PAUSE_MARGIN_MS = 5_000;
// The test moves the pages' clock through six pauses and typing debounces and two heartbeats' expiry instead of
// sleeping through them, so that clock runs this far ahead of the server's real-time pings.
const CLOCK_AHEAD_MS = 6 * (PAUSE_MARGIN_MS + VIBE64_SESSION_PRESENCE_DEBOUNCE_MS) + 2 * TYPING_MS;

// Temporary AI is the session header's first action, so it stays inline.
async function openTemporaryAi(page: Page) {
  await page.getByRole("button", { name: "Open temporary AI", exact: true }).click();
}

for (const engineId of ["codex", "opencode"]) {
  test(`${engineId} temporary typing stays in its conversation across browser tabs`, async ({ browser }, info) => {
    const server = await assistantStatusServer({ temporaryEngineId: engineId });
    server.state.session.agentSession.turn.active = false;
    Object.assign(server.state.session, { assistantSelection: { engineId } });
    // The AI's turn after Send runs until the test ends it, as a loaded host's runs on for seconds.
    server.temporary!.captured.nativeTurn = () => ({ status: "inProgress" });
    const context = await browser.newContext();
    // Both tabs keep the presence debounce and expiry on this one clock, which the test moves.
    await context.clock.install();
    // AI onboarding would otherwise cover the header in this fixture.
    await suppressAiOnboarding(context);
    const pages = await Promise.all([context.newPage(), context.newPage()]);
    const presence: Record<string, unknown>[] = [];
    const pageErrors: string[] = [];
    const chats = ["one", "two"].map((conversationId) => ({
      conversationId, title: `Chat ${conversationId}`, status: "ready", state: "open",
      draft: "", messages: [], attachments: [], agentSettings: {}
    }));
    const workspace = (page: Page) => page.getByRole("region", { name: "Temporary AI workspace" });
    const composer = (page: Page) => workspace(page).getByRole("textbox", { name: "Message temporary AI" });
    const typing = (page: Page) => workspace(page).locator("[data-assistant-composer-support]")
      .filter({ hasText: "John is typing…" });
    const working = (page: Page) => workspace(page).locator("[data-assistant-composer-support]")
      .filter({ hasText: "AI is working…" });
    try {
      await server.temporary!.seed(chats);
      await Promise.all(pages.map(async (page, index) => {
        page.on("pageerror", (error) => pageErrors.push(error.message));
        // The page's live connection is relayed, so its pings allow for the clock this test moves ahead.
        (await relayConversation(page, server)).allowClockAhead(CLOCK_AHEAD_MS);
        await page.route("**/agent-goal", (route) => route.fulfill({ json: { ok: true, status: "unsupported" } }));
        await page.route("**/agent-plan-usage", (route) => route.fulfill({ json: { ok: true, status: "unsupported" } }));
        await page.route(/\/assistants\/capabilities(?:\?|$)/u, (route) => route.fulfill({ json: { ok: true, engines: [] } }));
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
        await page.goto(`${server.url}${DASHBOARD_PATH}/env`);
        await openTemporaryAi(page);
        await expect(composer(page)).toBeVisible();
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

      await workspace(reader).getByRole("button", { name: "Chat two", exact: true }).click();
      await type("Still in the first chat");
      await expect(typing(reader)).toHaveCount(0);
      // That heartbeat has expired before the reader goes back, so one that reaches it late cannot show there either.
      await context.clock.runFor(TYPING_MS);
      await workspace(reader).getByRole("button", { name: "Main chat", exact: true }).click();
      await expect(reader.getByText("John is typing…", { exact: true })).toHaveCount(0);

      // Returning to the saved chat receives the next heartbeat, without copying draft text.
      await reader.reload();
      await openTemporaryAi(reader);
      await expect(composer(reader)).toBeVisible();
      await type("Ready to send");
      await expect(typing(reader)).toBeVisible();
      await workspace(writer).getByRole("button", { name: /^(Send message|Steer assistant)$/ }).click();
      // Typing shows once the AI's turn has ended: while it works, the chat says so instead.
      await expect(working(reader)).toBeVisible();
      await expect(typing(reader)).toHaveCount(0);
      // The server starts the turn within a second; the poll looks every 100 ms rather than backing off to a second.
      await expect.poll(() => server.temporary!.captured.startedTurns, { intervals: [100] }).toBe(1);
      await server.temporary!.endNativeTurn("one", { text: "Answered.", message: "Answered." });
      await expect(workspace(reader).getByText("Answered.", { exact: true })).toBeVisible();
      await expect(working(reader)).toHaveCount(0);
      // The heartbeat from before Send expires by itself, so the typing below is the writer's next one.
      await context.clock.runFor(TYPING_MS);
      await expect(typing(reader)).toHaveCount(0);
      const heartbeats = presence.length;
      await type("Close this conversation");
      await expect(typing(reader)).toBeVisible();
      expect(presence.length).toBeGreaterThan(heartbeats);
      await workspace(writer).getByRole("button", { name: "Close Chat one", exact: true }).click();
      await expect(typing(reader)).toHaveCount(0);
      // Typing presence expires by itself; the client sends no "stopped typing" request.
      expect(presence.some((entry) => entry.conversationId === "one" && entry.typing === true)).toBe(true);
      expect(presence.every((entry) => !Object.hasOwn(entry, "draft"))).toBe(true);
      expect(pageErrors).toEqual([]);
      const id = temporaryConversationId({ projectSlug: WORKSPACE_SLUG, sessionId: server.state.session.sessionId, conversationId: "one" });
      const canonical = `/api/assistant/app/conversations/${encodeURIComponent(id)}`;
      expect(server.state.requests.some(request => request === `GET ${canonical}` || request.startsWith(`GET ${canonical}?`))).toBe(true);
      expect(server.state.requests.filter(request => request === `POST ${canonical}/messages`)).toHaveLength(1);
      expect(server.state.subscriptions).toContain(id);
      expect(server.state.requests.filter(request => /\/temporary-conversations\/one\/(?:turns|stop)$/u.test(request))).toEqual([]);
      expect(server.connectionCount()).toBe(2);
    } finally {
      await context.close();
      await server.close();
    }
  });
}
