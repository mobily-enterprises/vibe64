import { expect, test } from "@playwright/test";
import { assistantStatusServer, relayConversation } from "./support/assistant-status-server";
import { BASE_URL, DEVELOPMENT_PATH, directChatSessionId, directChatSessionPayload } from "./support/base-shell-data";
import { mockDirectChatSession } from "./support/base-shell-mocks";
import { fulfillJson, routeApiEndpoint } from "./support/base-shell/http";
import { touchTarget } from "./support/touch-target";

// The owner's simple plan machine (7 Dec 2026): "A failure in the tests should stop things, with the correct message,
// and then the retry is up to the user." A plan whose full test suite failed shows its headline where the next step is,
// and Fix it and Retry. Nothing else: the failure's message, first error lines and log stay in the plan's record, for
// the AI (8 Dec 2026). A plan whose final check couldn't run says which check and why under its headline (9 Dec 2026).
const owner = "plan-stopped-owner";
const session = `/vibe64/sessions/${directChatSessionId}`;
const idlePreview = { available: false, disabledReason: "Run an output target first.", href: "", kind: "url" };
const FIRST_LINES = ["✖ tests/threads.test.js", "  AssertionError: expected 2 to equal 3", "    at threads.test.js:41:7"];
const STOPPED = { state: "stopped", at: new Date().toISOString(), stopped: {
  reason: "check-failed", summary: "unit tests failed", stoppedIn: "checking", part: "unit tests",
  message: "The plan's final check stopped at its first failing part: unit tests (npm test) exited 1.",
  firstLines: FIRST_LINES, checkId: "c-1234", log: "vibe64-helper check follow c-1234" } };
// 9 Dec 2026: a quick check a test machine refused stopped a plan whose card read only "the final check couldn't run".
const REFUSED = "The plan's final check couldn't run (jskit check): the test machine refused the check: its /dev/shm is 64 MB, " +
  "under the 1 GB a browser check needs.";
const NOT_RUN = { state: "stopped", at: new Date().toISOString(), stopped: {
  reason: "check-not-run", summary: "the final check couldn't run", stoppedIn: "checking", part: "jskit check", message: REFUSED } };
const step = (planState: object) => ({ step: "implementation", items: 6, built: 6, tested: 6, working: [], ready: [], blocked: [], waiting: [], planState });
// The reads an open session's page makes beyond mockDirectChatSession's, answered as a ready session with nothing
// running (as session-idle-quiet.spec.ts answers them), and the plan, stopped.
const SESSION_READS = [
  ["/vibe64/settings", { ok: true, promptHints: { enabled: false } }],
  ["/vibe64/sessions/current", { ok: true, sessionId: directChatSessionId }],
  ["/vibe64/onboarding", { ok: true, available: true, inspection: { state: "ready", diagnostics: [] }, templates: [],
    environmentSetup: { missingKeys: [], warning: "" } }],
  ["/vibe64/pages/stars", { ok: true, pages: [] }],
  ["/vibe64/accounts/codex-providers", { ok: true, providers: [] }],
  ["/vibe64/accounts/ai-connections", { ok: true, connections: [] }],
  [`/vibe64/usage-recordings/sessions/${directChatSessionId}/current`, { recording: null, serverTime: new Date().toISOString() }],
  [`${session}/agent-session`, { ok: true }],
  [`${session}/assistant-access`, { ok: true, available: true, canUse: true, ownerOnly: false }],
  [`${session}/work`, { ok: true, unsaved: false, operation: null, updateOperation: null }],
  [`${session}/updates/check`, { ok: true, updateAvailable: false, status: "up-to-date" }],
  [`${session}/renewal`, { ok: true, renewal: null, viewerScope: owner }],
  [`${session}/source-editor/stars`, { ok: true, files: [] }],
  [`${session}/passes`, { ok: true, sessionId: directChatSessionId, unavailable: null, passes: [], recommendation: "" }],
  [`${session}/ai-tasks`, { ok: true, tasks: [], viewerId: owner }],
  [`${session}/main-chat-approvals`, { ok: true, sessionId: directChatSessionId, owner: true, practice: false,
    viewer: { id: owner, username: owner, displayName: owner }, ownerName: owner, entries: [] }],
  [`${session}/outputs`, { ok: true, activeTerminal: null, outputRuns: [], outputTargets: [],
    preview: { state: "idle", canStart: false, canRestart: false, canShowLog: false },
    openTarget: { ...idlePreview, label: "Open browser", previewHref: "" },
    previewTarget: { ...idlePreview, label: "Preview", targetHref: "" } }]
] as const;

function planRead(planState: object = STOPPED) {
  const text = "Status: active\n# Threads report\n\n- [~] Item 1\n- [~] Item 2\n- [~] Item 3\n- [~] Item 4\n- [~] Item 5\n- [~] Item 6\n";
  const current = { title: "Threads report", status: "active", revision: "a".repeat(64), progressRevision: "b".repeat(64), step: step(planState),
    updatedAt: new Date().toISOString(), updatedHow: "updated", changedSince: { files: 0, more: false } };
  const total = Array.from(text).length;
  return { ok: true, sessionId: directChatSessionId, available: true, status: "active", title: current.title, revision: current.revision,
    built: 6, checked: 0, total: 6, archiveId: "", current, history: [], text, progressRevision: current.progressRevision,
    progressAvailable: false, progressText: "", offset: 0, nextOffset: total, totalCharacters: total, hasMore: false };
}

for (const viewport of [{ width: 390, phone: true }, { width: 1280, phone: false }]) {
  test.describe(`a stopped plan at ${viewport.width}px`, () => {
    test.use({ viewport: { width: viewport.width, height: 844 }, hasTouch: viewport.phone, isMobile: viewport.phone });

    test("@plan-stopped shows one row, its headline with Fix it and Retry, and no message, error lines or log, each sending the plan's own action", async ({ page }, info) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await mockDirectChatSession(page);
      for (const [endpoint, payload] of SESSION_READS) await routeApiEndpoint(page, endpoint, (route) => fulfillJson(route, payload));
      await routeApiEndpoint(page, `${session}/work-plan`, (route) => fulfillJson(route, planRead()));
      // Main chat sends through its conversation owner, not a plain POST: the page reaches the real one for this
      // session through the relay (as direct-chat.spec.ts does), which records each message it is given.
      const conversationOwner = await assistantStatusServer({ session: structuredClone(directChatSessionPayload) });
      await relayConversation(page, conversationOwner);
      const sent = conversationOwner.state.messages;
      try {
        await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}?session=${directChatSessionId}`);
        await expect(page.getByLabel("Message AI assistant")).toBeVisible();
        const card = page.getByTestId("vibe64-next-step");
        await expect(card).toHaveAttribute("data-state", "stopped");
        await expect(card.getByText("Plan stopped: unit tests failed", { exact: true })).toBeVisible();
        // The record's message, first error lines and log never reach the card.
        await expect(card.getByText(STOPPED.stopped.message, { exact: true })).toHaveCount(0);
        await expect(card.locator("pre")).toHaveCount(0);
        await expect(card).not.toContainText(FIRST_LINES[1]);
        await expect(card).not.toContainText("vibe64-helper");
        await expect(card).not.toContainText("Full log");
        await expect(card.getByRole("button", { name: "Copy the log command" })).toHaveCount(0);
        // Fix it, the one filled button, and Retry: nothing else, and no Continue or Stop anywhere above the message box.
        const fix = card.getByRole("button", { name: "Fix it", exact: true });
        const retry = card.getByRole("button", { name: "Retry", exact: true });
        await expect(fix).toBeVisible();
        await expect(retry).toBeVisible();
        await expect(card.locator(".v-btn--variant-flat")).toHaveCount(1);
        await expect(card.getByRole("button", { name: /^(Continue|Stop|Show more)$/u })).toHaveCount(0);
        // One compact row (8 Dec 2026): the headline is the card's one line of text, with no stop's message or line
        // saying why an action waits under it, and on a computer the actions sit beside it.
        await expect(card.locator("p")).toHaveCount(1);
        await expect(card).not.toContainText("available when this answer ends");
        if (!viewport.phone) {
          const headline = await card.getByText("Plan stopped: unit tests failed", { exact: true }).boundingBox();
          const fixBox = await fix.boundingBox();
          expect(headline && fixBox && fixBox.y < headline.y + headline.height && headline.y < fixBox.y + fixBox.height).toBe(true);
        }
        if (viewport.phone) {
          for (const button of [fix, retry]) expect((await touchTarget(button)).height).toBeGreaterThanOrEqual(48);
        }
        // Nothing scrolls sideways, on a phone either.
        expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
        await page.screenshot({ path: info.outputPath(`plan-stopped-${viewport.width}.png`), animations: "disabled" });

        await fix.click();
        await expect.poll(() => sent.length).toBe(1);
        expect(sent[0]).toMatchObject({ message: "Fix what stopped the plan.", passAction: "fix" });
        await retry.click();
        await expect.poll(() => sent.length).toBe(2);
        expect(sent[1]).toMatchObject({ message: "Resume the plan where it stopped.", passAction: "continue" });
        expect(errors).toEqual([]);
      } finally {
        await page.close();
        await conversationOwner.close();
      }
    });

    test("@plan-stopped says under its headline which check couldn't run and why, and keeps Fix it and Retry on its row", async ({ page }, info) => {
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await mockDirectChatSession(page);
      for (const [endpoint, payload] of SESSION_READS) await routeApiEndpoint(page, endpoint, (route) => fulfillJson(route, payload));
      await routeApiEndpoint(page, `${session}/work-plan`, (route) => fulfillJson(route, planRead(NOT_RUN)));
      const conversationOwner = await assistantStatusServer({ session: structuredClone(directChatSessionPayload) });
      await relayConversation(page, conversationOwner);
      try {
        await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}?session=${directChatSessionId}`);
        await expect(page.getByLabel("Message AI assistant")).toBeVisible();
        const card = page.getByTestId("vibe64-next-step");
        await expect(card).toHaveAttribute("data-state", "stopped");
        await expect(card.getByText("Plan stopped: the final check couldn't run", { exact: true })).toBeVisible();
        const why = card.getByTestId("vibe64-plan-stopped-why");
        await expect(why).toBeVisible();
        await expect(why).toHaveText(REFUSED);
        // Under the headline, three lines at most, and the message box still in view.
        const headline = await card.getByText("Plan stopped: the final check couldn't run", { exact: true }).boundingBox();
        const whyBox = await why.boundingBox();
        expect(headline && whyBox && whyBox.y >= headline.y + headline.height - 1).toBe(true);
        const lineHeight = await why.evaluate((element) => Number.parseFloat(getComputedStyle(element).lineHeight));
        expect(whyBox && whyBox.height <= lineHeight * 3 + 4 + 1).toBe(true);
        await expect(page.getByLabel("Message AI assistant")).toBeInViewport();
        await expect(card.getByRole("button", { name: "Fix it", exact: true })).toBeVisible();
        await expect(card.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
        expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
        await page.screenshot({ path: info.outputPath(`plan-stopped-not-run-${viewport.width}.png`), animations: "disabled" });
        expect(errors).toEqual([]);
      } finally {
        await page.close();
        await conversationOwner.close();
      }
    });
  });
}
