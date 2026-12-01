import { expect, test, type Page, type Route } from "@playwright/test";

import { assistantStatusServer, relayConversation } from "./support/assistant-status-server";
import { BASE_URL, DEVELOPMENT_PATH, directChatSessionId, directChatSessionPayload } from "./support/base-shell-data";
import { mockDirectChatSession } from "./support/base-shell/codex-mocks";
import { fulfillJson, routeApiEndpoint } from "./support/base-shell/http";
import { suppressAiOnboarding } from "./support/suppressAiOnboarding";

// A host's question about a problem raised in a session, in the browser: the server records it as the session's
// problem_consents and publishes the change (tests/server/problemConsents.unit.test.js and problemRaise.unit.test.js
// cover that through the real raise, host answer and routes); the session's chat shows it at once as a card above the
// message box, Allow sends the answer and shows the host's words, and Not now puts it away. Here the page's HTTP is
// mocked, the session's change comes over the real realtime socket, and the allow and dismiss routes answer as the
// service does for a fake host.

const ACCESS = { id: "access-14d", question: "Let the workspace's team read this project for 14 days to diagnose it?", reference: "PR-1042" };
const LOGS = { id: "logs-7d", question: "Let the workspace's team read this project's logs for 7 days?", reference: "PR-1043" };
const HOST_ANSWER = "The workspace's team can read this project until 15 December. They will write on PR-1042.";

type Consent = typeof ACCESS;

/** The editor on the session's page, its session read from `consents`, and each answer the routes were sent. */
async function consentWorld(page: Page, server: Awaited<ReturnType<typeof assistantStatusServer>>) {
  let consents: Array<Consent & { askedAt: string }> = [];
  const answered: string[] = [];
  // The host's refusal of the next answer, as the allow route gives it.
  let refusal = "";
  await suppressAiOnboarding(page);
  await mockDirectChatSession(page);
  await relayConversation(page, server);
  await routeApiEndpoint(page, `/vibe64/sessions/${directChatSessionId}`, (route: Route) => fulfillJson(route, {
    ...directChatSessionPayload,
    revision: server.state.session.revision,
    metadata: { ...directChatSessionPayload.metadata,
      ...consents.length ? { problem_consents: JSON.stringify({ schema: "vibe64.problem-consents.v1", consents }) } : {} }
  }));
  // The assistant is connected and idle, so the chat is as the person sees it between turns.
  await routeApiEndpoint(page, `/vibe64/sessions/${directChatSessionId}/agent-session`, (route: Route) => fulfillJson(route, {
    ok: true, ...directChatSessionPayload.agentSession
  }));
  const answers = new RegExp(`/api(?:/app/[^/]+)?/vibe64/sessions/${directChatSessionId}/problem-consents/([^/?]+)/(allow|dismiss)(?:\\?.*)?$`, "u");
  await page.route(answers, (route: Route) => {
    const [, rawId, kind] = answers.exec(new URL(route.request().url()).pathname)!;
    const consentId = decodeURIComponent(rawId);
    answered.push(`${route.request().method()} ${kind} ${consentId} ${route.request().postData() || ""}`);
    if (refusal) {
      const error = refusal;
      refusal = "";
      return route.fulfill({ status: 409, contentType: "application/json",
        body: JSON.stringify({ ok: false, code: "vibe64_problem_consent_refused", error }) });
    }
    consents = consents.filter((consent) => consent.id !== consentId);
    server.sessionChanged("problem-consents-changed", { clientRefresh: { includeList: true } });
    return fulfillJson(route, { ok: true, sessionId: directChatSessionId, consentId, ...kind === "allow" ? { message: HOST_ANSWER } : {} });
  });
  return {
    answered,
    // What the server does when the host answers a raised problem with a question: records it, then publishes.
    ask(consent: Consent) {
      consents = [...consents, { ...consent, askedAt: new Date().toISOString() }];
      server.sessionChanged("problem-consents-changed", { clientRefresh: { includeList: true } });
    },
    refuseNext(error: string) {
      refusal = error;
    }
  };
}

test("@problem-consents a host's question shows at once as a card in the chat; Allow shows its answer, Not now puts it away", async ({ page }, info) => {
  const server = await assistantStatusServer({ session: structuredClone(directChatSessionPayload) });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const world = await consentWorld(page, server);
    const chat = page.getByRole("region", { name: "Session chat" });
    const showChat = page.getByRole("button", { name: "Show chat", exact: true });
    const card = (consent: Consent) => page.getByTestId("vibe64-problem-consent").filter({ hasText: consent.question });
    const answer = page.getByTestId("vibe64-problem-consent-answer");
    const composer = page.getByLabel("Message AI assistant");
    const open = async () => {
      await expect(chat.or(showChat).first()).toBeVisible();
      if (await showChat.isVisible()) await showChat.click();
      await expect(composer).toBeVisible();
    };

    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
    await open();
    await expect(page.getByTestId("vibe64-problem-consent")).toHaveCount(0);

    // The AI raised a problem and the host asked a question about it: the card comes without a reload, above the
    // message box.
    world.ask(ACCESS);
    await expect(card(ACCESS)).toBeVisible();
    await expect(card(ACCESS)).toContainText("About the problem raised as PR-1042.");
    const [cardBox, composerBox] = [await card(ACCESS).boundingBox(), await composer.boundingBox()];
    expect(cardBox!.y + cardBox!.height).toBeLessThanOrEqual(composerBox!.y);
    // It stays through a reload until the person answers it.
    await page.reload();
    await open();
    await expect(card(ACCESS)).toBeVisible();

    for (const width of [360, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await open();
        await expect(card(ACCESS)).toBeVisible();
        const allow = card(ACCESS).getByRole("button", { name: "Allow", exact: true });
        const notNow = card(ACCESS).getByRole("button", { name: "Not now", exact: true });
        await expect(allow).toBeVisible();
        await expect(notNow).toBeVisible();
        // Nothing runs past the card's edge or the page's.
        expect(await card(ACCESS).evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await card(ACCESS).scrollIntoViewIfNeeded();
        await page.screenshot({ path: info.outputPath(`consent-card-${width}-${scheme}.png`), animations: "disabled" });
      }
    }

    // A refusal from the host stays beside the card, which stays.
    await page.emulateMedia({ colorScheme: "light" });
    world.refuseNext("Only the workspace's owner can let the team in.");
    await card(ACCESS).getByRole("button", { name: "Allow", exact: true }).click();
    await expect(card(ACCESS).getByRole("alert")).toHaveText("Only the workspace's owner can let the team in.");
    await expect(card(ACCESS)).toBeVisible();

    // Allow: the answer goes to its own route, the card goes, and the host's words stay until Close.
    await card(ACCESS).getByRole("button", { name: "Allow", exact: true }).click();
    await expect(answer).toContainText(`Allowed: ${ACCESS.question}`);
    await expect(answer).toContainText(HOST_ANSWER);
    await expect(card(ACCESS)).toHaveCount(0);
    for (const width of [360, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await open();
        await expect(answer).toBeVisible();
        await answer.scrollIntoViewIfNeeded();
        await page.screenshot({ path: info.outputPath(`consent-allowed-${width}-${scheme}.png`), animations: "disabled" });
      }
    }
    await answer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(answer).toHaveCount(0);

    // Not now: a second question goes away, and the host is told nothing (the dismiss route only).
    world.ask(LOGS);
    await expect(card(LOGS)).toBeVisible();
    await card(LOGS).getByRole("button", { name: "Not now", exact: true }).click();
    await expect(card(LOGS)).toHaveCount(0);
    await expect(answer).toHaveCount(0);
    expect(world.answered).toEqual([`POST allow ${ACCESS.id} {}`, `POST allow ${ACCESS.id} {}`, `POST dismiss ${LOGS.id} {}`]);
    // A reload shows no card: both are answered.
    await page.reload();
    await open();
    await expect(page.getByTestId("vibe64-problem-consent")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await server.close();
  }
});
