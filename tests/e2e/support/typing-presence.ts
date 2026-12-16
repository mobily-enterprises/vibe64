import { expect, type BrowserContext, type Locator, type Page } from "@playwright/test";
import { VIBE64_SESSION_PRESENCE_DEBOUNCE_MS } from "@local/vibe64-runtime/shared";
import { WORKSPACE_SLUG } from "./base-shell-data";
import { assistantStatusServer, relayConversation } from "./assistant-status-server";
import { poll } from "./poll";

type StatusServer = Awaited<ReturnType<typeof assistantStatusServer>>;

// How long a typing heartbeat shows on the other tab, on that tab's clock.
const TYPING_MS = 3_000;
// How far ahead of every tab's clock the clock stops before a keystroke: pausing at a moment already past is refused.
const PAUSE_MARGIN_MS = 5_000;

/**
 * Typing presence between a context's tabs, on the one page clock the test moves through the 5 s typing debounce and
 * the 3 s expiry instead of waiting them out in real time. Each tab that joins has its heartbeats answered here and
 * sent to the other tabs, as John for the first tab and Mary for the next, timed on the page's clock.
 *
 * The moved clock runs ahead of the server's real-time pings, by as much as `keystrokes` calls to type and `expiries`
 * calls to expire move it, which each tab's live connection allows for; each move is made from a ping, as real time
 * would have brought the server's by then, so no tab finds its connection silent and cycles it (which drops the
 * typing it shows). Call before the context opens its pages: the clock is installed here.
 */
export async function typingPresence(context: BrowserContext, server: StatusServer, { keystrokes, expiries = 0 }: {
  keystrokes: number; expiries?: number;
}) {
  await context.clock.install();
  const clockAhead = keystrokes * (PAUSE_MARGIN_MS + VIBE64_SESSION_PRESENCE_DEBOUNCE_MS) + expiries * TYPING_MS;
  const presence: Record<string, unknown>[] = [];
  // How many of those heartbeats the server has sent on to the other tabs.
  let answered = 0;
  const tabs: Page[] = [];
  const relays: Array<Awaited<ReturnType<typeof relayConversation>>> = [];
  // Every tab's live connection has just heard from the server, as before each move of the clock.
  const pingTabs = () => Promise.all(relays.map((relay) => relay.ping()));
  const moves = { keystrokes: 0, expiries: 0 };
  return {
    /** Every heartbeat the tabs sent, as each sent it. */
    presence,
    /** Relays `page`'s live connection to the server and answers its heartbeats as tab `index` (0 is John). */
    async join(page: Page, index: number) {
      const relay = await relayConversation(page, server);
      relay.allowClockAhead(clockAhead);
      relays.push(relay);
      tabs.push(page);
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
        answered += 1;
      });
    },
    /**
     * Types `text` into `composer` and moves the clock through the debounce: the heartbeat goes out one debounce after
     * the keystroke, never sooner. The clock stops before the keystroke and only this moves it through that wait, so
     * nothing has been sent halfway through it however long the machine takes. `whileShown` then runs with the clock
     * still stopped: the heartbeat expires on that clock, so the other tabs show it for as long as `whileShown` takes,
     * however long the machine takes to deliver and draw it. The clock runs again once it returns.
     */
    async type(composer: Locator, text: string, whileShown: () => Promise<unknown> = async () => {}) {
      moves.keystrokes += 1;
      expect(moves.keystrokes, "keystrokes this test declared to typingPresence").toBeLessThanOrEqual(keystrokes);
      await pingTabs();
      // The clock can only stop at a moment still ahead of every tab's clock.
      const now = Math.max(...await Promise.all(tabs.map((page) => page.evaluate(() => Date.now()))));
      await context.clock.pauseAt(now + PAUSE_MARGIN_MS);
      const sent = presence.length;
      await composer.fill(text);
      await context.clock.runFor(VIBE64_SESSION_PRESENCE_DEBOUNCE_MS / 2);
      expect(presence).toHaveLength(sent);
      // Nothing the moved clock ran took the writer out of the composer, which would drop the typing.
      await expect(composer).toBeFocused();
      await context.clock.runFor(VIBE64_SESSION_PRESENCE_DEBOUNCE_MS / 2);
      await poll(() => presence.length).toBe(sent + 1);
      // The server has sent it on to the other tabs.
      await poll(() => answered).toBe(sent + 1);
      await whileShown();
      // Page loads and the rest of each tab's work run on the clock again.
      await context.clock.resume();
    },
    /**
     * Sends every tab that `name`, a person with no tab here, is typing in Main chat, timed on the tabs' clock. The
     * server sends a tab its events in the order it publishes them, so a tab showing this has already received every
     * heartbeat answered before it.
     */
    someoneTypes(name: string) {
      return tabs[0].evaluate(() => Date.now()).then((now) => server.presence({
        actorId: "member-elsewhere", displayName: name, originId: "elsewhere", sequence: 1, typing: true,
        projectSlug: WORKSPACE_SLUG, sessionId: server.state.session.sessionId,
        updatedAt: new Date(now).toISOString(), expiresAt: new Date(now + TYPING_MS).toISOString()
      }));
    },
    /** Moves the clock past a heartbeat's expiry. */
    async expire() {
      moves.expiries += 1;
      expect(moves.expiries, "expiries this test declared to typingPresence").toBeLessThanOrEqual(expiries);
      await pingTabs();
      await context.clock.runFor(TYPING_MS);
    }
  };
}
