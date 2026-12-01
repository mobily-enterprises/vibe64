import { expect, test, type Page, type Route } from "@playwright/test";

import { assistantStatusServer } from "./support/assistant-status-server";
import { DEVELOPMENT_PATH, directChatSessionId, directChatSessionPayload } from "./support/base-shell-data";
import { fulfillJson } from "./support/base-shell/http";
import { suppressAiOnboarding } from "./support/suppressAiOnboarding";

// A host's question about a problem raised in a session, in the browser: the server records it as the session's
// problem_consents and publishes the change (tests/server/problemConsents.unit.test.js and problemRaise.unit.test.js
// cover that through the real raise, host answer and routes); the session's chat shows it at once as a card above the
// message box, about the host's reference and its link, Allow sends the answer and shows the host's words, and Not now
// puts it away. Here the editor is served by the browser tests' status server, which answers every request the page
// makes as a quiet session's (so the shots show the chat as a person sees it, with no error) and sends the session's
// change over its real realtime socket; the allow and dismiss routes answer as the service does for a fake host. The
// fake host words its question and its answer as a hosting service does, naming itself as the reader.

const LINK = "https://help.example.test/requests/PR-1042";
const ACCESS = { id: "access-14d", reference: "PR-1042", link: LINK,
  question: "Your AI raised ticket PR-1042 to Vibe64. Let Vibe64 read example-target-app for 14 days to diagnose it?" };
const SHORTER = { id: "access-7d", reference: "PR-1043", link: "",
  question: "Your AI raised ticket PR-1043 to Vibe64. Let Vibe64 read example-target-app for 7 days to diagnose it?" };
const HOST_ANSWER = "Vibe64 may read example-target-app, without changing anything, until 15 December 2026. Withdraw it in Management → Tickets.";

type Consent = typeof ACCESS;

/** The editor's session, its problem consents the server's, and each answer the routes were sent. */
async function consentWorld(page: Page, server: Awaited<ReturnType<typeof assistantStatusServer>>) {
  const answered: string[] = [];
  // The host's refusal of the next answer, as the allow route gives it.
  let refusal = "";
  const session = server.state.session;
  // What the service records on the session, then publishes so its page reads it again.
  const record = (consents: Array<Record<string, unknown>>) => {
    session.metadata = { ...session.metadata,
      problem_consents: JSON.stringify({ schema: "vibe64.problem-consents.v1", consents }) };
    server.sessionChanged("problem-consents-changed", { clientRefresh: { includeList: true } });
  };
  const recorded = () => JSON.parse(session.metadata.problem_consents || '{"consents":[]}').consents as Array<Record<string, unknown>>;
  await suppressAiOnboarding(page);
  // The two reads the status server leaves to each spec: the project needs no setup, and its Preview is idle.
  await page.route(/\/vibe64\/onboarding(?:\?.*)?$/u, (route: Route) => fulfillJson(route, {
    ok: true, available: true, inspection: { state: "ready", diagnostics: [] }, templates: [],
    environmentSetup: { missingKeys: [], warning: "" }
  }));
  const idle = { available: false, disabledReason: "Run an output target first.", href: "", kind: "url" };
  await page.route(new RegExp(`/vibe64/sessions/${directChatSessionId}/outputs(?:\\?.*)?$`, "u"), (route: Route) => fulfillJson(route, {
    ok: true, activeTerminal: null, outputRuns: [], outputTargets: [],
    preview: { state: "idle", canStart: false, canRestart: false, canShowLog: false },
    openTarget: { ...idle, label: "Open browser", previewHref: "" },
    previewTarget: { ...idle, label: "Preview", targetHref: "" }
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
    record(recorded().filter((consent) => consent.id !== consentId));
    return fulfillJson(route, { ok: true, sessionId: directChatSessionId, consentId, ...kind === "allow" ? { message: HOST_ANSWER } : {} });
  });
  return {
    answered,
    // What the server does when the host answers a raised problem with a question: records it, then publishes.
    ask(consent: Consent) {
      record([...recorded(), { ...consent, askedAt: new Date().toISOString() }]);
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
  // Every request the page makes is answered: none fails, but the host's own refusal below.
  const failed: string[] = [];
  page.on("response", (response) => {
    const { pathname } = new URL(response.url());
    if (pathname.startsWith("/api/") && response.status() >= 400 && !pathname.includes("/problem-consents/")) {
      failed.push(`${response.request().method()} ${pathname} ${response.status()}`);
    }
  });
  const snackbar = page.locator(".v-snackbar--active");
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
    await page.goto(`${server.url}${DEVELOPMENT_PATH}`);
    await open();
    await expect(page.getByTestId("vibe64-problem-consent")).toHaveCount(0);

    // The AI raised a problem and the host asked a question about it: the card comes without a reload, above the
    // message box.
    world.ask(ACCESS);
    await expect(card(ACCESS)).toBeVisible();
    await expect(card(ACCESS)).toContainText("About the problem raised as PR-1042.");
    await expect(card(ACCESS).getByRole("link", { name: "PR-1042" })).toHaveAttribute("href", LINK);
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
        await expect.soft(snackbar).toHaveCount(0);
        expect.soft(failed).toEqual([]);
        await page.screenshot({ path: info.outputPath(`consent-card-${width}-${scheme}.png`), animations: "disabled" });
      }
    }

    // A refusal from the host stays beside the card, which stays.
    await page.emulateMedia({ colorScheme: "light" });
    world.refuseNext("Only the workspace's owner can let Vibe64 read this project.");
    await card(ACCESS).getByRole("button", { name: "Allow", exact: true }).click();
    await expect(card(ACCESS).getByRole("alert")).toHaveText("Only the workspace's owner can let Vibe64 read this project.");
    await expect(card(ACCESS)).toBeVisible();

    // Allow: the answer goes to its own route, the card goes, and the host's words stay until Close.
    await card(ACCESS).getByRole("button", { name: "Allow", exact: true }).click();
    // The card is now the host's answer, titled Allowed; the question is not shown again.
    await expect(answer.locator(".text-title-small")).toHaveText("Allowed");
    await expect(answer).toContainText(HOST_ANSWER);
    await expect(answer).not.toContainText(ACCESS.question);
    await expect(card(ACCESS)).toHaveCount(0);
    for (const width of [360, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      for (const scheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme: scheme });
        await open();
        await expect(answer).toBeVisible();
        await answer.scrollIntoViewIfNeeded();
        await expect.soft(snackbar).toHaveCount(0);
        await page.screenshot({ path: info.outputPath(`consent-allowed-${width}-${scheme}.png`), animations: "disabled" });
      }
    }
    await answer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(answer).toHaveCount(0);

    // Not now: a second question goes away, and the host is told nothing (the dismiss route only).
    world.ask(SHORTER);
    await expect(card(SHORTER)).toBeVisible();
    await card(SHORTER).getByRole("button", { name: "Not now", exact: true }).click();
    await expect(card(SHORTER)).toHaveCount(0);
    await expect(answer).toHaveCount(0);
    expect(world.answered).toEqual([`POST allow ${ACCESS.id} {}`, `POST allow ${ACCESS.id} {}`, `POST dismiss ${SHORTER.id} {}`]);
    // A reload shows no card: both are answered.
    await page.reload();
    await open();
    await expect(page.getByTestId("vibe64-problem-consent")).toHaveCount(0);
    expect(errors).toEqual([]);
    expect(failed).toEqual([]);
    expect(server.state.unexpectedRequests).toEqual([]);
  } finally {
    await server.close();
  }
});
