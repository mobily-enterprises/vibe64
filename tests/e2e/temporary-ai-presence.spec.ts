import { expect, test, type Page } from "@playwright/test";
import { temporaryConversationId } from "@local/vibe64-sessions/shared/conversation";
import { DASHBOARD_PATH, WORKSPACE_SLUG } from "./support/base-shell-data";
import { assistantStatusServer } from "./support/assistant-status-server";
import { poll } from "./support/poll";
import { suppressAiOnboarding } from "./support/suppressAiOnboarding";
import { typingPresence } from "./support/typing-presence";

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
    const typingTabs = await typingPresence(context, server, { keystrokes: 7, expiries: 1 });
    // AI onboarding would otherwise cover the header in this fixture.
    await suppressAiOnboarding(context);
    const pages = await Promise.all([context.newPage(), context.newPage()]);
    const { presence } = typingTabs;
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
        await typingTabs.join(page, index);
        await page.route("**/agent-goal", (route) => route.fulfill({ json: { ok: true, status: "unsupported" } }));
        await page.route("**/agent-plan-usage", (route) => route.fulfill({ json: { ok: true, status: "unsupported" } }));
        await page.route(/\/assistants\/capabilities(?:\?|$)/u, (route) => route.fulfill({ json: { ok: true, engines: [] } }));
        await page.goto(`${server.url}${DASHBOARD_PATH}/env`);
        await openTemporaryAi(page);
        await expect(composer(page)).toBeVisible();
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

      await workspace(reader).getByRole("button", { name: "Chat two", exact: true }).click();
      await type("Still in the first chat");
      // The other chat does not show the first chat's typing.
      await expect(typing(reader)).toHaveCount(0);
      await workspace(reader).getByRole("button", { name: "Main chat", exact: true }).click();
      await expect(reader.getByText("John is typing…", { exact: true })).toHaveCount(0);
      // Typing in the first chat, sent on while the reader shows Main chat, does not show there: Sam's typing, sent after
      // it, shows alone, so the reader has received the writer's heartbeat and left it out.
      await type("Still typing in the first chat", async () => {
        await typingTabs.someoneTypes("Sam");
        await expect(reader.locator("[data-assistant-composer-support]").filter({ hasText: "Sam is typing…" })).toBeVisible();
        await expect(reader.getByText("John is typing…", { exact: true })).toHaveCount(0);
      });

      // Returning to the saved chat receives the next heartbeat, without copying draft text.
      await reader.reload();
      await openTemporaryAi(reader);
      await expect(composer(reader)).toBeVisible();
      await type("Ready to send", () => expect(typing(reader)).toBeVisible());
      await workspace(writer).getByRole("button", { name: /^(Send message|Steer assistant)$/ }).click();
      // Typing shows once the AI's turn has ended: while it works, the chat says so instead.
      await expect(working(reader)).toBeVisible();
      await expect(typing(reader)).toHaveCount(0);
      await poll(() => server.temporary!.captured.startedTurns).toBe(1);
      await server.temporary!.endNativeTurn("one", { text: "Answered.", message: "Answered." });
      await expect(workspace(reader).getByText("Answered.", { exact: true })).toBeVisible();
      await expect(working(reader)).toHaveCount(0);
      // The heartbeat from before Send expires by itself, so the typing below is the writer's next one.
      await typingTabs.expire();
      await expect(typing(reader)).toHaveCount(0);
      const heartbeats = presence.length;
      await type("Close this conversation", () => expect(typing(reader)).toBeVisible());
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
      // Past its timeout, Playwright has already closed the test's contexts: closing this one again would fail, and its
      // error would replace the one that says where the test stopped.
      try { if (info.status !== "timedOut") await context.close(); }
      finally { await server.close(); }
    }
  });
}
