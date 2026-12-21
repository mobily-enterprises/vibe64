import { expect, test, type Locator, type Page } from "@playwright/test";
import { assistantStatusServer, relayConversation } from "./support/assistant-status-server";
import { BASE_URL, DEVELOPMENT_PATH, directChatSessionId, directChatSessionPayload } from "./support/base-shell-data";
import { mockDirectChatSession } from "./support/base-shell-mocks";
import { fulfillJson, routeApiEndpoint } from "./support/base-shell/http";
import { touchTarget } from "./support/touch-target";

// A plan is on until the person pauses it (15 Dec 2026): there is no Stopped state. When the plan can't go on by itself
// it waits for the person ("Waiting for you: <why>"), and Retry (21 Dec 2026), or their next message, carries it on;
// Pause lets what runs finish and holds the plan, a message then is ordinary chat, and Resume turns it back on. The
// page's plan is its work-plan read, answered here as the server's record would leave it after each step; the chat
// sends through the real conversation owner (the status server), which records each message it is given.
const owner = "plan-waiting-owner";
const session = `/vibe64/sessions/${directChatSessionId}`;
const idlePreview = { available: false, disabledReason: "Run an output target first.", href: "", kind: "url" };
const QUESTION = "Waiting for you: the AI asked you something";
const WORKING = "Plan: working · 3 of 6 built";
const PAUSED = "Paused · 3 of 6 built";
// The plan's record (plans/state.json, schemaVersion 2): on, building, and waiting only when it can't go on by itself.
const record = (fields: object = {}) => ({ schemaVersion: 2, on: true, phase: "building", at: new Date().toISOString(), ...fields });
const WAITING = record({ waiting: { kind: "question", why: "the AI asked you something", message: "" } });
const step = (planState: object | null, built = 3) => ({ step: "implementation", items: 6, built, tested: built, working: [],
  ready: built ? [] : [{ item: 1, title: "A build of an own release" }], blocked: [], waiting: [], planState });
// The reads an open session's page makes beyond mockDirectChatSession's, answered as a ready session (as
// session-idle-quiet.spec.ts answers them).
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

function planRead(planState: object | null) {
  // No record: a plan saved and not approved yet, nothing of it built.
  const built = planState ? 3 : 0;
  const text = "Status: active\n# Threads report\n\n" + Array.from({ length: 6 }, (_, index) => `- [${index < built ? "x" : " "}] Item ${index + 1}`).join("\n") + "\n";
  const current = { title: "Threads report", status: "active", revision: "a".repeat(64), progressRevision: "b".repeat(64), step: step(planState, built),
    updatedAt: new Date().toISOString(), updatedHow: "updated", changedSince: { files: 0, more: false } };
  const total = Array.from(text).length;
  return { ok: true, sessionId: directChatSessionId, available: true, status: "active", title: current.title, revision: current.revision,
    built, checked: built, total: 6, archiveId: "", current, history: [], text, progressRevision: current.progressRevision,
    progressAvailable: false, progressText: "", offset: 0, nextOffset: total, totalCharacters: total, hasMore: false };
}

/**
 * The session's page with the plan's record `first`, and the conversation owner behind its chat. `plan(next)` moves the
 * record as the server would and announces it (work-plan-changed); `turn(active)` starts or ends the AI's turn.
 */
async function planWorld(page: Page, first: object | null) {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let planState = first;
  await mockDirectChatSession(page);
  for (const [endpoint, payload] of SESSION_READS) await routeApiEndpoint(page, endpoint, (route) => fulfillJson(route, payload));
  await routeApiEndpoint(page, `${session}/work-plan`, (route) => fulfillJson(route, planRead(planState)));
  const conversationOwner = await assistantStatusServer({ session: structuredClone(directChatSessionPayload) });
  await relayConversation(page, conversationOwner);
  return {
    errors,
    conversationOwner,
    sent: conversationOwner.state.messages,
    plan(next: object | null) {
      planState = next;
      conversationOwner.sessionChanged("work-plan-changed");
    },
    turn(active: boolean) {
      conversationOwner.state.session.agentSession.turn = active
        ? { ...conversationOwner.state.session.agentSession.turn, active: true, id: "turn-plan", state: "active" }
        : { ...conversationOwner.state.session.agentSession.turn, active: false, id: "", state: "idle" };
      conversationOwner.publishTurn();
    }
  };
}

/** Types a message in the chat's box and sends it, as the person does. */
async function sendMessage(page: Page, text: string) {
  await page.getByLabel("Message AI assistant").fill(text);
  await page.getByRole("button", { name: "Send message", exact: true }).click();
}

/** The card's buttons, by name: exactly these, so no Continue, and no other of the plan's actions, shows beside them. */
async function expectButtons(card: Locator, names: string[]) {
  for (const name of names) await expect(card.getByRole("button", { name, exact: true })).toBeVisible();
  await expect(card.getByRole("button", { name: /^Continue$/u })).toHaveCount(0);
  for (const other of ["Pause", "Resume", "Retry", "Stop"].filter((name) => !names.includes(name))) {
    await expect(card.getByRole("button", { name: other, exact: true })).toHaveCount(0);
  }
}

/** Nothing scrolls sideways, on a phone either, and every action is a 48dp target on a touch screen. */
async function expectFits(page: Page, card: Locator, phone: boolean) {
  if (phone) {
    for (const button of await card.getByRole("button").all()) expect((await touchTarget(button)).height).toBeGreaterThanOrEqual(48);
  }
  expect(await card.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
}

for (const viewport of [{ width: 390, phone: true }, { width: 1280, phone: false }]) {
  test.describe(`a plan that waits or is paused at ${viewport.width}px`, () => {
    test.use({ viewport: { width: viewport.width, height: 844 }, hasTouch: viewport.phone, isMobile: viewport.phone });

    test("@plan-waiting a plan whose turn asked a question waits for you with Pause and Retry, and Retry or your reply carries it on", async ({ page }, info) => {
      const world = await planWorld(page, WAITING);
      try {
        await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}?session=${directChatSessionId}`);
        await expect(page.getByLabel("Message AI assistant")).toBeVisible();
        const card = page.getByTestId("vibe64-next-step");
        await expect(card).toHaveAttribute("data-state", "waiting");
        await expect(card.locator(".vibe64-next-step__headline")).toHaveText(QUESTION);
        // Retry, the filled next step, and Pause, a text button (every stop shows its reason and Retry, 21 Dec 2026).
        await expectButtons(card, ["Pause", "Retry"]);
        await expect(card.locator(".v-btn--variant-flat")).toHaveCount(1);
        await card.getByRole("button", { name: "Show more", exact: true }).click();
        await expect(card.getByText("Your next message carries the plan on.", { exact: true })).toBeVisible();
        await expectFits(page, card, viewport.phone);
        await page.screenshot({ path: info.outputPath(`plan-waiting-${viewport.width}.png`), animations: "disabled" });

        // The plan view says the same, in its waiting banner.
        await page.getByRole("button", { name: "View active plan", exact: true }).click();
        const dialog = page.getByRole("dialog", { name: "Plan and history", exact: true });
        await expect(dialog.getByTestId("vibe64-plan-waiting")).toContainText(QUESTION);
        await expect(dialog.getByTestId("vibe64-plan-waiting")).toContainText("Your next message carries the plan on.");
        await expect(dialog.getByText("Waiting for you", { exact: true })).toBeVisible();
        await dialog.getByRole("button", { name: "Close plan", exact: true }).click();
        await expect(dialog).toHaveCount(0);

        // Retry sends the plan's own action: the server's Resume of the waiting plan, which goes on with its next step.
        await card.getByRole("button", { name: "Retry", exact: true }).click();
        await expect.poll(() => world.sent.length).toBe(1);
        expect(world.sent[0]).toMatchObject({ planAction: "resume" });

        // The reply is an ordinary message: no plan action rides with it. The server carries the plan on with it.
        await sendMessage(page, "Use the existing threads table.");
        await expect.poll(() => world.sent.length).toBe(2);
        expect(world.sent[1]).toMatchObject({ message: "Use the existing threads table." });
        expect(world.sent[1]).not.toHaveProperty("planAction");
        expect(world.sent[1]).not.toHaveProperty("passAction");
        world.plan(record());
        world.turn(true);
        await expect(card).toHaveAttribute("data-state", "running");
        await expect(card.locator(".vibe64-next-step__headline")).toHaveText(WORKING);
        await expectButtons(card, ["Pause", "Stop"]);
        await expectFits(page, card, viewport.phone);
        expect(world.errors).toEqual([]);
      } finally {
        await page.close();
        await world.conversationOwner.close();
      }
    });

    test("@plan-waiting Pause during a turn holds the plan once it ends, a message then is ordinary chat, and Resume carries it on", async ({ page }, info) => {
      const world = await planWorld(page, record());
      try {
        // The plan's turn runs as the page opens: its conversation reads as working, which takes messages as steering.
        world.turn(true);
        await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}?session=${directChatSessionId}`);
        await expect(page.getByLabel("Message AI assistant")).toBeVisible();
        world.turn(true);
        const card = page.getByTestId("vibe64-next-step");
        await expect(card).toHaveAttribute("data-state", "running");
        await expect(card.locator(".vibe64-next-step__headline")).toHaveText(WORKING);
        // Pause beside Stop, both text buttons: Stop ends the turn now, Pause holds the plan after it.
        await expectButtons(card, ["Pause", "Stop"]);
        await expect(card.locator(".v-btn--variant-flat")).toHaveCount(0);
        await expectFits(page, card, viewport.phone);

        await card.getByRole("button", { name: "Pause", exact: true }).click();
        await expect.poll(() => world.sent.length).toBe(1);
        expect(world.sent[0]).toMatchObject({ message: "Pause", planAction: "pause" });
        // Pause interrupts nothing: the turn runs on, with its Stop, under the paused plan.
        expect(world.conversationOwner.state.interrupts).toBe(0);
        world.plan(record({ on: false }));
        await expect(card).toHaveAttribute("data-state", "paused");
        await expect(card.locator(".vibe64-next-step__headline")).toHaveText(PAUSED);
        await expectButtons(card, ["Resume", "Stop"]);

        // The turn ends: Paused, with Resume its one filled action, and nothing of the plan starts.
        world.turn(false);
        await expect(card.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
        await expect(card).toHaveAttribute("data-state", "paused");
        await expect(card.locator(".vibe64-next-step__headline")).toHaveText(PAUSED);
        await expectButtons(card, ["Resume"]);
        await expect(card.locator(".v-btn--variant-flat")).toHaveCount(1);
        await expectFits(page, card, viewport.phone);
        await page.screenshot({ path: info.outputPath(`plan-paused-${viewport.width}.png`), animations: "disabled" });

        // A message while paused is ordinary chat: no plan action, and the plan stays paused.
        await sendMessage(page, "What does item 4 change?");
        await expect.poll(() => world.sent.length).toBe(2);
        expect(world.sent[1]).toMatchObject({ message: "What does item 4 change?" });
        expect(world.sent[1]).not.toHaveProperty("planAction");
        await expect(card).toHaveAttribute("data-state", "paused");
        await expect(card.locator(".vibe64-next-step__headline")).toHaveText(PAUSED);

        // Resume: the plan is on again, and its next turn runs.
        await card.getByRole("button", { name: "Resume", exact: true }).click();
        await expect.poll(() => world.sent.length).toBe(3);
        expect(world.sent[2]).toMatchObject({ message: "Resume", planAction: "resume" });
        world.plan(record());
        world.turn(true);
        await expect(card).toHaveAttribute("data-state", "running");
        await expect(card.locator(".vibe64-next-step__headline")).toHaveText(WORKING);
        await expectButtons(card, ["Pause", "Stop"]);
        expect(world.errors).toEqual([]);
      } finally {
        await page.close();
        await world.conversationOwner.close();
      }
    });

    // 21 Dec 2026, mobilynet: a saved plan read "Plan ready: approve it to start …" with no Implement anywhere, and the
    // owner typed "implement". Every stop shows its action: the plan-ready card's Implement plan starts it.
    test("@plan-waiting a saved plan offers Implement plan on its card, and pressing it starts the plan", async ({ page }, info) => {
      const world = await planWorld(page, null);
      try {
        await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}?session=${directChatSessionId}`);
        await expect(page.getByLabel("Message AI assistant")).toBeVisible();
        const card = page.getByTestId("vibe64-next-step");
        const implement = card.getByRole("button", { name: "Implement plan", exact: true });
        await expect(implement).toBeVisible();
        await expect(card.locator(".v-btn--variant-flat")).toHaveCount(1);
        await expectFits(page, card, viewport.phone);
        await page.screenshot({ path: info.outputPath(`plan-ready-${viewport.width}.png`), animations: "disabled" });
        await implement.click();
        await expect.poll(() => world.sent.length).toBe(1);
        expect(world.sent[0]).toMatchObject({ planRevision: "a".repeat(64) });
        expect(world.errors).toEqual([]);
      } finally {
        await page.close();
        await world.conversationOwner.close();
      }
    });
  });
}
