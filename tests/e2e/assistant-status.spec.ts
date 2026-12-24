import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { DASHBOARD_PATH, viewports } from "./support/base-shell-data";
import { assistantStatusServer, json } from "./support/assistant-status-server";
import { closeMenu, expectSteady } from "./support/settled-ui";
import { suppressAiOnboarding } from "./support/suppressAiOnboarding";
import { touchTarget } from "./support/touch-target";

let server: Awaited<ReturnType<typeof assistantStatusServer>>;
let pageErrors: string[];
test.beforeEach(async ({ page }) => {
  server = await assistantStatusServer();
  await suppressAiOnboarding(page);
  pageErrors = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
});
test.afterEach(async ({ page }, info) => {
  try {
    // Where a failed test ended, beside its trace; a passing test's last screen is read by no one.
    if (info.status !== info.expectedStatus && !page.isClosed()) {
      await page.screenshot({ path: info.outputPath("final.png"), fullPage: true }).catch(() => {});
    }
    await info.attach("requests", { body: JSON.stringify({
      checks: server.state.checkCount, details: server.state.detailCount,
      checkTimes: server.state.checkTimes, requests: server.state.requests,
      connectionAttempts: server.state.connectionAttempts, subscriptions: server.state.subscriptions,
      conversationReads: server.state.conversationReads,
      unexpectedRequests: server.state.unexpectedRequests,
      messages: server.state.messages, interrupts: server.state.interrupts,
      goalCommands: server.state.goalCommands,
      pageErrors
    }, null, 2), contentType: "application/json" });
  } finally {
    // The server closes, and the checks below run, even when the last screen could not be taken.
    await server.close();
  }
  expect(pageErrors).toEqual([]);
  expect(server.state.unexpectedRequests).toEqual([]);
});

const warning = (page: Page) => page.getByText("Assistant status could not be verified.", { exact: true }).first();
const steer = (page: Page) => page.getByRole("button", { name: "Steer assistant" });
const composer = (page: Page) => page.getByLabel("Message AI assistant");
const busy = (response) => json(response, { ok: false, code: "vibe64_agent_write_mode_busy", error: "Another assistant operation is starting.", retryable: true });

async function openChat(page: Page) {
  await page.goto(`${server.url}${DASHBOARD_PATH}/env`);
  await expect(composer(page)).toBeVisible();
}

// The assistant check starts once Socket.IO connects. The Socket.IO client takes
// the browser's own timers when it is created, before its WebSocket opens, so
// holding that WebSocket until the page clock is installed puts the check's
// timers on the page clock while Socket.IO's heartbeat stays real. A paused clock
// moves only when the test moves it.
async function openChatOnPageClock(page: Page, { paused = false } = {}) {
  const requested = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  await page.routeWebSocket(/\/socket\.io\//u, async (socket) => {
    requested.resolve();
    await released.promise;
    socket.connectToServer();
  });
  const opened = openChat(page);
  await requested.promise;
  await page.clock.install();
  // A second ahead of the browser's time, so the pause cannot fall behind it.
  if (paused) await page.clock.pauseAt(Date.now() + 1_000);
  released.resolve();
  await opened;
}

// A coded startup failure is retried only through Retry. Opened on the page clock, every timer the failure leaves is
// on it, so ninety seconds moved on it would run any automatic retry; one that went out is seen arriving.
async function expectNoAutomaticRetryFor90Seconds(page: Page) {
  await page.clock.fastForward(90_000);
  await expectSteady(() => server.state.checkCount, 1, 1_000);
}

// The forced disconnect's automatic retry goes on the page clock, paused first, so only a click can reconnect.
// Needs a page opened with openChatOnPageClock.
async function forceDisconnectOnPausedClock(page: Page) {
  await page.clock.pauseAt(Date.now() + 1_000);
  server.state.rejectConnections = true;
  server.forceDisconnect();
}

async function expectCanonicalConversation({ sends = 0, goals = 0, connections = 1, httpRead = true } = {}) {
  const route = `/api/assistant/app/conversations/${encodeURIComponent(server.conversationId)}`;
  if (httpRead) await expect.poll(() => server.state.requests.some(request => request === `GET ${route}` || request.startsWith(`GET ${route}?`))).toBe(true);
  await expect.poll(() => server.state.conversationReads.filter(id => id === server.conversationId).length).toBeGreaterThanOrEqual(connections);
  await expect.poll(() => server.state.subscriptions.filter(id => id === server.conversationId).length).toBeGreaterThanOrEqual(connections);
  await expect.poll(() => server.connectionCount()).toBe(1);
  expect(server.state.connectionAttempts).toBe(connections);
  expect(server.state.requests.filter(request => request === `POST ${route}/messages`)).toHaveLength(sends);
  expect(server.state.requests.filter(request => request === `POST ${route}/goal`)).toHaveLength(goals);
  if (goals) expect(server.state.requests).toContain(`GET ${route}/goal`);
  const legacy = `/vibe64/sessions/${server.state.session.sessionId}`;
  expect(server.state.requests.filter(request => [
    `POST ${legacy}/agent-message`, `POST ${legacy}/agent-turn/interrupt`, `GET ${legacy}/conversation-log`,
    `GET ${legacy}/agent-goal`, `POST ${legacy}/agent-goal`
  ].includes(request))).toEqual([]);
}

test("startup failure explains the cause and preserves the draft through manual recovery", async ({ page }, info) => {
  const error = "The assistant cannot start because the server's temporary directory path is too long. Ask the workspace administrator to shorten TMPDIR, then retry.";
  server.state.session.agentSession.turn.active = false;
  server.state.checks.push((response) => json(response, { ok: false, code: "vibe64_agent_control_path_too_long", error }, 400));
  await openChatOnPageClock(page);
  const banner = page.locator("[data-vibe64-connection-recovery]");
  const retry = page.getByRole("button", { name: "Retry connection", exact: true });
  await expect(banner).toContainText(error);
  const draft = "Keep this draft while the workspace is repaired.";
  await composer(page).fill(draft);
  for (const viewport of [{ width: 390, height: 844 }, { width: 768, height: 1024 }, { width: 1280, height: 900 }]) {
    await page.setViewportSize(viewport);
    await expect(banner).toBeVisible();
    await expect(retry).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(composer(page)).toHaveValue(draft);
    await page.screenshot({ path: info.outputPath(`startup-failed-${viewport.width}.png`) });
  }
  await expectNoAutomaticRetryFor90Seconds(page);
  await expect(warning(page)).toHaveCount(0);
  await retry.click();
  await expect(banner).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
  await expect(composer(page)).toHaveValue(draft);
  expect(server.state.messages).toHaveLength(0);
  expect(server.state.interrupts).toBe(0);
});

test("healthy assistant can receive steering in the built client", async ({ page }) => {
  await page.goto(`${server.url}${DASHBOARD_PATH}/env`);
  await expect(page.getByLabel("Message AI assistant")).toBeVisible();
  await expect(page.getByRole("button", { name: "Starred (0)", exact: true })).toBeVisible();
  await page.getByLabel("Message AI assistant").fill("Preserve my work.");
  await expect(page.getByRole("button", { name: "Steer assistant" })).toBeEnabled();
  await page.getByRole("button", { name: "Steer assistant" }).click();
  await expect.poll(() => server.state.messages.length).toBe(1);
  expect(server.state.messages[0].message).toBe("Preserve my work.");
  await expect(page.getByLabel("Message AI assistant")).toHaveValue("");
  await expectCanonicalConversation({ sends: 1 });
});

test("failed control recovery keeps Retry and Renew accessible above a checkpoint warning", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  server.state.session.agentSession.turn.active = false;
  Object.assign(server.state.session, { backgroundTasks: [{
    id: "codex_turn_checkpoint", status: "failed", error: "Checkpoint identity differs."
  }] });
  server.state.checks.push((response) => json(response, { ok: false,
    code: "vibe64_agent_control_recovery_failed", error: "The assistant connection could not be verified." }, 409));
  await openChatOnPageClock(page);
  const banner = page.locator("[data-vibe64-connection-recovery]");
  const renew = banner.getByRole("button", { name: "Renew session", exact: true });
  await expect(banner.getByRole("button", { name: "Retry connection", exact: true })).toBeInViewport({ ratio: 1 });
  await expect(renew).toBeInViewport({ ratio: 1 });
  await expect(page.getByText("Recovery snapshot not saved", { exact: true })).toBeVisible();
  await composer(page).fill("Keep my draft while I choose recovery.");
  await renew.click();
  await expect(page.getByRole("dialog", { name: "Renew this session", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Close session renewal", exact: true }).click();
  await expect(composer(page)).toHaveValue("Keep my draft while I choose recovery.");
  await expectNoAutomaticRetryFor90Seconds(page);
  expect(server.state.messages).toEqual([]);
});

test("long goal keeps Pause and full-goal Close visible on small screens", async ({ page }, info) => {
  Object.assign(server.state.session, { assistantSelection: { engineId: "codex" } });
  const objective = "Complete the approved customer configuration plan, preserving existing work and checking each stage. ".repeat(45);
  const actions = server.state.goalCommands;
  const goal = { id: "goal-long", status: "active", objective, createdAt: "1970-01-01T00:00:20.000Z", timeUsedSeconds: 390 };
  server.state.goal = { status: "available", goal, target: { segmentId: "codex:thread-long-goal", capabilities: {
    goals: true, goalBudgets: true, goalCommands: Object.fromEntries(["set", "pause", "resume", "cancel"]
      .map(action => [action, { delivery: "control", interruptsTurn: false }]))
  } } };
  server.state.updateGoal = action => {
    goal.status = action.action === "pause" ? "paused" : "active";
    return goal;
  };
  await page.route("**/agent-plan-usage", (route) => route.fulfill({ json: { ok: true, status: "unsupported" } }));
  await page.route(/\/assistants\/capabilities(?:\?|$)/u, (route) => route.fulfill({ json: { ok: true, engines: [] } }));
  await page.route("**/temporary-conversations", (route) => route.fulfill({ json: { ok: true, conversations: [] } }));
  await openChat(page);
  const goalRunning = page.getByRole("button", { name: "Goal running", exact: true });
  for (const viewport of [{ width: 320, height: 640 }, { width: 390, height: 420 }, { width: 768, height: 1024 }, { width: 1280, height: 844 }]) {
    await page.setViewportSize(viewport);
    await goalRunning.click();
    const pause = page.getByRole("button", { name: "Pause goal", exact: true });
    const cancel = page.getByRole("button", { name: "Cancel goal", exact: true });
    const full = page.getByRole("button", { name: "View full goal", exact: true });
    await expect(pause).toBeInViewport({ ratio: 1 });
    await expect(cancel).toBeInViewport({ ratio: 1 });
    await expect(full).toBeInViewport({ ratio: 1 });
    await expect(page.locator(".assistant-goal__details")).not.toContainText(objective);
    await page.screenshot({ path: info.outputPath(`goal-${viewport.width}x${viewport.height}.png`), animations: "disabled" });
    await full.click();
    const dialog = page.getByRole("dialog", { name: "Full goal", exact: true });
    await expect(dialog).toContainText(objective);
    const close = dialog.getByRole("button", { name: "Close", exact: true });
    await expect(close).toBeInViewport({ ratio: 1 });
    await expect.poll(() => dialog.locator(".v-card-text").evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
    await page.screenshot({ path: info.outputPath(`full-goal-${viewport.width}x${viewport.height}.png`), animations: "disabled" });
    await close.click();
    await expect(dialog).toHaveCount(0);
    await closeMenu(page, goalRunning);
  }
  await goalRunning.click();
  await page.getByRole("button", { name: "Pause goal", exact: true }).click();
  // The paused goal continues from the chat's next step, its one Continue; the menu points there.
  await expect(page.getByText("Continue it above the message box.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Resume goal", exact: true })).toHaveCount(0);
  const nextStep = page.getByTestId("vibe64-next-step");
  await expect(nextStep.locator(".vibe64-next-step__headline")).toHaveText("Goal paused");
  await expect(nextStep.getByRole("button", { name: "Continue", exact: true })).toBeEnabled();
  expect(actions).toEqual([expect.objectContaining({ action: "pause", expectedSegmentId: "codex:thread-long-goal", expectedGoalId: "goal-long" })]);
  await expectCanonicalConversation({ goals: 1 });
});

test("a blocked goal can be cancelled without resuming and stays cleared after reload", async ({ page }, info) => {
  server.state.session.assistantSelection = { engineId: "codex" };
  const objective = "Complete the approved customer configuration plan. ".repeat(30);
  server.state.goal = { status: "available", goal: {
    id: "goal-blocked", status: "blocked", objective, createdAt: "1970-01-01T00:00:30.000Z", timeUsedSeconds: 400
  }, target: { segmentId: "codex:thread-blocked", capabilities: {
    goals: true, goalBudgets: true, goalCommands: Object.fromEntries(["set", "pause", "resume", "cancel"]
      .map(action => [action, { delivery: "control", interruptsTurn: false }]))
  } } };
  const actions = server.state.goalCommands;
  const cancelReceived = Promise.withResolvers<void>();
  const releaseCancel = Promise.withResolvers<void>();
  server.state.updateGoal = async () => {
    cancelReceived.resolve();
    await releaseCancel.promise;
    server.state.goal!.goal = null;
    return null;
  };
  await page.route("**/agent-plan-usage", (route) => route.fulfill({ json: { ok: true, status: "unsupported" } }));
  await page.route(/\/assistants\/capabilities(?:\?|$)/u, (route) => route.fulfill({ json: { ok: true, engines: [] } }));
  await page.route("**/temporary-conversations", (route) => route.fulfill({ json: { ok: true, conversations: [] } }));
  await openChat(page);
  await composer(page).fill("Keep my unsent draft.");
  const goalBlocked = page.getByRole("button", { name: "Goal blocked", exact: true });
  for (const width of [390, 768, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await goalBlocked.click();
    await expect(page.getByRole("button", { name: "Cancel goal", exact: true })).toBeInViewport({ ratio: 1 });
    await expect(page.getByText("Continue it above the message box.", { exact: true })).toBeInViewport({ ratio: 1 });
    await page.screenshot({ path: info.outputPath(`blocked-goal-${width}.png`), animations: "disabled" });
    await closeMenu(page, goalBlocked);
  }
  await goalBlocked.click();
  await page.getByRole("button", { name: "Cancel goal", exact: true }).click();
  await cancelReceived.promise;
  try {
    await expect(page.getByRole("button", { name: "Cancelling…", exact: true })).toBeDisabled();
  } finally {
    releaseCancel.resolve();
  }
  await expect(page.getByRole("button", { name: "Set goal", exact: true })).toBeVisible();
  expect(actions).toEqual([{ action: "cancel", expectedSegmentId: "codex:thread-blocked", expectedGoalId: "goal-blocked" }]);
  await expect(composer(page)).toHaveValue("Keep my unsent draft.");
  expect(server.state.messages).toEqual([]);
  expect(server.state.interrupts).toBe(0);
  await page.reload();
  await expect(page.getByRole("button", { name: "Set goal", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Set goal", exact: true }).click();
  await expect(page.getByLabel("Goal objective")).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel goal", exact: true })).toHaveCount(0);
  await expectCanonicalConversation({ goals: 1, connections: 2 });
});

// The conversation owner supplies the live turn, so a hung detail read (retried
// after its 20 s deadline) no longer holds the chat.
test("a hung initial session read does not block the chat", async ({ page }) => {
  server.state.detailHandler = () => {};
  await openChat(page);
  await expect.poll(() => server.state.detailCount).toBe(1);
  await composer(page).fill("Keep this unsent draft.");
  await expect(steer(page)).toBeEnabled();
  await expect(composer(page)).toHaveValue("Keep this unsent draft.");
  expect(server.state.interrupts).toBe(0);
});

for (const viewport of viewports) {
  test(`disconnected AI account explains sign-in and preserves the draft at ${viewport.width}px`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    server.state.session.assistantSelection = { engineId: "codex" };
    await page.route("**/agent-goal", (route) => route.fulfill({ json: { ok: true, status: "unsupported" } }));
    await page.route("**/agent-plan-usage", (route) => route.fulfill({ json: { ok: true, status: "unsupported" } }));
    await page.route(/\/assistants\/capabilities(?:\?|$)/u, (route) => route.fulfill({ json: { ok: true, engines: [] } }));
    await page.route("**/temporary-conversations", (route) => route.fulfill({ json: { ok: true, conversations: [] } }));
    await openChat(page);
    await composer(page).fill("Keep this draft while I sign in.");
    await expect(steer(page)).toBeEnabled();
    Object.assign(server.state.assistantAccess, { available: false, canUse: false });
    server.state.checks.push((response) => json(response, {
      ok: false, code: "vibe64_assistant_connection_unavailable",
      error: "Codex (OpenAI) isn't connected. Reconnect it in AI Accounts or choose another model."
    }, 409));
    server.connectionsChanged();
    const banner = page.locator("[data-vibe64-connection-recovery]");
    await expect(banner).toContainText("Codex (OpenAI) isn't connected. Reconnect it in AI Accounts or choose another model. Your draft is kept.");
    await expect(warning(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Retry connection", exact: true })).toHaveCount(0);
    const accounts = banner.getByRole("button", { name: "Go to AI Accounts", exact: true });
    await expect(accounts).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("account-disconnected.png"), animations: "disabled" });
    await accounts.click();
    await expect(page.getByRole("dialog")).toContainText("Account settings");
    await page.getByRole("button", { name: "Close account settings", exact: true }).click();
    expect(server.state.checkCount).toBe(2);
    Object.assign(server.state.assistantAccess, { available: true, canUse: true });
    server.connectionsChanged();
    await expect(banner).toHaveCount(0);
    await expect(steer(page)).toBeEnabled();
    await expect(composer(page)).toHaveValue("Keep this draft while I sign in.");
    expect(server.state.messages).toHaveLength(0);
    expect(server.state.interrupts).toBe(0);
  });

  test(`busy status recovers with draft and layout intact at ${viewport.width}px`, async ({ page }, info) => {
    const draft = "Do not lose this draft or send it automatically.";
    await page.setViewportSize(viewport);
    server.state.checks.push(busy, busy);
    await openChat(page);
    await composer(page).fill(draft);
    await expect(warning(page)).toBeVisible();
    await page.screenshot({ path: info.outputPath("busy.png") });
    await expect(page.getByRole("button", { name: "Waiting for the connection to recover" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
    server.progress("The assistant kept working during verification recovery.");
    await expect(page.getByText("The assistant kept working during verification recovery.", { exact: true })).toBeVisible();
    await expect(steer(page)).toBeEnabled();
    await expect(warning(page)).toHaveCount(0);
    await expect(composer(page)).toHaveValue(draft);
    expect(server.state.checkCount).toBe(3);
    expect(server.state.messages).toHaveLength(0);
    expect(server.state.interrupts).toBe(0);
    const bounds = await steer(page).boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width);
    expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(viewport.height);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("recovered.png") });
    await steer(page).click();
    await expect.poll(() => server.state.messages.length).toBe(1);
    expect(server.state.messages[0].message).toBe(draft);
    await expect(composer(page)).toHaveValue("");
  });
}

for (const failure of ["http-503", "connection-reset", "invalid-json"]) {
  test(`recovers from ${failure} without reloading`, async ({ page }) => {
    const recovery = Promise.withResolvers<void>();
    server.state.checks.push(async (response) => {
      // The editor's own 503 for this check, as JSKIT's error handler answers it (OpenCode's bridge closing as the
      // server stops, openCodeHostPreparation.js): every failure the editor answers carries a code, so the page says so
      // at once and retries. An uncoded 5xx is followed instead (the next test).
      if (failure === "http-503") {
        json(response, { error: "The OpenCode bridge is shutting down.", code: "vibe64_opencode_closed", params: {}, details: {} }, 503);
      } else if (failure === "invalid-json") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"ok":');
      }
      else {
        // Chromium may transparently retry a reused socket closed before any
        // response. Reset mid-body, once the browser has the response's headers,
        // so the failure reaches the application.
        const headersReceived = page.waitForResponse((answer) => answer.request().method() === "POST" &&
          new URL(answer.url()).pathname.endsWith("/agent-session"));
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"ok":');
        await headersReceived;
        response.destroy();
      }
    });
    server.state.checks.push(async (response) => {
      await recovery.promise;
      json(response, { ok: true, ...server.state.session.agentSession });
    });
    // The warning shows only until the retry a second later; the paused page clock holds that retry,
    // so a busy machine cannot let the warning come and go before it is seen.
    await openChatOnPageClock(page, { paused: true });
    await composer(page).fill("Keep my draft.");
    await expect(warning(page)).toBeVisible();
    recovery.resolve();
    await page.clock.resume();
    await expect(steer(page)).toBeEnabled();
    await expect(composer(page)).toHaveValue("Keep my draft.");
    expect(server.state.checkCount).toBe(2);
    expect(server.state.messages).toHaveLength(0);
  });
}

// A 5xx without a code is not the editor's (a proxy's, or the hosted edge's 502 or 504), so the check may never have
// reached it: the page sends the check again a second later and says nothing meanwhile (vibe64HeldRequest.js).
test("an uncoded 503 during the check repeats it a second later and never says the status is unverified", async ({ page }) => {
  // Each time the warning's text enters the page, from its first load on: one look for its absence could fall between
  // its coming and its going.
  await page.addInitScript((text) => {
    const shown: string[] = [];
    Object.assign(window, { assistantWarningShown: shown });
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.type === "characterData" ? [record.target] : [...record.addedNodes]) {
          if (!["SCRIPT", "STYLE"].includes(node.nodeName) && node.textContent?.includes(text)) shown.push(node.textContent);
        }
      }
    }).observe(document, { childList: true, characterData: true, subtree: true });
  }, "Assistant status could not be verified.");
  const warningsShown = () => page.evaluate(() => (window as unknown as { assistantWarningShown: string[] }).assistantWarningShown.length);
  server.state.checks.push((response) => json(response, { ok: false, error: "Temporarily unavailable" }, 503));
  // Each check's time on the page clock, which moves only when the test moves it.
  const checkTimes: number[] = [];
  await page.route("**/agent-session", async (route) => {
    if (route.request().method() === "POST") checkTimes.push(await page.evaluate(() => Date.now()));
    await route.fallback();
  });
  await openChatOnPageClock(page, { paused: true });
  await composer(page).fill("Keep my draft.");
  await expect.poll(() => checkTimes.length).toBe(1);
  // The paused page clock holds the repeat: nothing is sent again, and the assistant is still loading.
  const loading = page.getByText("Loading assistant…", { exact: true }).first();
  await expect(loading).toBeVisible();
  await expect(page.getByRole("button", { name: "Waiting for the assistant to load" })).toBeDisabled();
  await expectSteady(async () => ({ checks: checkTimes.length, loading: await loading.isVisible(), warnings: await warningsShown() }),
    { checks: 1, loading: true, warnings: 0 }, 1_000);
  await page.clock.runFor(900);
  await expectSteady(() => checkTimes.length, 1, 500);
  await page.clock.resume();
  await expect(steer(page)).toBeEnabled();
  await expect(composer(page)).toHaveValue("Keep my draft.");
  expect(server.state.checkCount).toBe(2);
  expect(checkTimes[1] - checkTimes[0]).toBeGreaterThanOrEqual(1_000);
  expect(server.state.messages).toHaveLength(0);
  expect(await page.evaluate(() => (window as unknown as { assistantWarningShown: string[] }).assistantWarningShown)).toEqual([]);
});

test("repeated failures back off instead of flooding the server", async ({ page }) => {
  server.state.checks.push(busy, busy, busy, busy);
  // Each check's time on the page clock, which moves only when the test moves it.
  const checkTimes: number[] = [];
  await page.route("**/agent-session", async (route) => {
    if (route.request().method() === "POST") checkTimes.push(await page.evaluate(() => Date.now()));
    await route.fallback();
  });
  await openChatOnPageClock(page, { paused: true });
  await composer(page).fill("Waiting for recovery.");
  for (let index = 1; index < 5; index += 1) {
    await expect.poll(() => checkTimes.length).toBe(index);
    // The busy answer is handled and the next check scheduled.
    await expect(warning(page)).toBeVisible();
    const wait = 1_000 * 2 ** (index - 1);
    await page.clock.runFor(wait * 0.9);
    await expectSteady(() => checkTimes.length, index, 500);
    await page.clock.runFor(wait * 0.2);
  }
  await page.clock.resume();
  await expect(steer(page)).toBeEnabled();
  expect(server.state.checkCount).toBe(5);
  for (let index = 1; index < 5; index += 1) {
    expect(checkTimes[index] - checkTimes[index - 1]).toBeGreaterThanOrEqual(900 * 2 ** (index - 1));
  }
});

for (const viewport of viewports) {
  test(`normal session loading and reload show no recovery banner at ${viewport.width}px`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    const draft = "Keep this draft while the assistant loads.";
    for (const [index, load] of ["initial", "reload"].entries()) {
      const release = Promise.withResolvers<void>();
      server.state.checks.push(async (response) => {
        await release.promise;
        json(response, { ok: true });
      });
      try {
        if (load === "initial") await openChat(page);
        else await page.reload();
        await expect.poll(() => server.state.checkCount).toBe(index + 1);
        await expect(page.getByText("Loading assistant…", { exact: true }).first()).toBeVisible();
        await expect(page.locator("[data-vibe64-connection-recovery]")).toHaveCount(0);
        await expect(warning(page)).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Waiting for the assistant to load" })).toBeDisabled();
        await composer(page).fill(draft);
        await expect(composer(page)).toHaveValue(draft);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: info.outputPath(`${load}.png`) });
      } finally {
        release.resolve();
      }
      await expect(steer(page)).toBeEnabled();
      await expect(composer(page)).toHaveValue(draft);
      expect(server.state.messages).toHaveLength(0);
      expect(server.state.interrupts).toBe(0);
    }
  });
}

test("hung provider check times out and a late response cannot undo recovery", async ({ page }) => {
  let heldResponse;
  server.state.checks.push((response) => { heldResponse = response; });
  await openChatOnPageClock(page);
  await composer(page).fill("Preserve this through the timeout.");
  await expect.poll(() => server.state.checkCount).toBe(1);
  await page.clock.fastForward(45_000);
  await expect(steer(page)).toBeEnabled();
  expect(server.state.checkCount).toBe(2);
  expect(heldResponse.destroyed).toBe(true);
  // The timeout, not a reconnect, ended the hung check.
  expect(server.state.connectionAttempts).toBe(1);
  json(heldResponse, { ok: false, error: "Late obsolete failure" });
  await expect(steer(page)).toBeEnabled();
  await expect(warning(page)).toHaveCount(0);
  await expect(composer(page)).toHaveValue("Preserve this through the timeout.");
});

test("reconnect cancels a pending check and recovers once", async ({ page }) => {
  let heldResponse;
  server.state.checks.push((response) => { heldResponse = response; });
  await openChat(page);
  await composer(page).fill("Reconnect without losing this.");
  await expect.poll(() => server.state.checkCount).toBe(1);
  await expect.poll(() => server.state.subscriptions.length).toBeGreaterThan(0);
  server.disconnect();
  await expect(steer(page)).toBeEnabled();
  expect(server.state.checkCount).toBe(2);
  expect(heldResponse.destroyed).toBe(true);
  await expect(composer(page)).toHaveValue("Reconnect without losing this.");
  await expectCanonicalConversation({ connections: 2, httpRead: false });
});

test("offline then online restores steering without a reload", async ({ page, context }) => {
  await openChat(page);
  await composer(page).fill("Survive going offline.");
  await expect(steer(page)).toBeEnabled();
  await context.setOffline(true);
  server.disconnect();
  // A lost connection never stops the assistant, and the chat says so rather than calling its work unknown.
  await expect(page.getByText("Connection lost. Reconnecting — this does not stop the assistant.", { exact: true }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Waiting for the connection to recover" })).toBeDisabled();
  await context.setOffline(false);
  await expect(steer(page)).toBeEnabled();
  await expect(composer(page)).toHaveValue("Survive going offline.");
  // The same turn is still running and its progress keeps arriving, after the reconnect and after a reload.
  server.progress("Still working after the reconnect.");
  await expect(page.getByText("Still working after the reconnect.", { exact: true })).toBeVisible();
  await page.reload();
  await expect(steer(page)).toBeEnabled();
  server.progress("Still working after the reload.");
  await expect(page.getByText("Still working after the reload.", { exact: true })).toBeVisible();
  expect(server.state.messages).toHaveLength(0);
  expect(server.state.interrupts).toBe(0);
});

for (const viewport of viewports) {
  test(`server-forced disconnect recovers automatically at ${viewport.width}px`, async ({ page }, info) => {
    await page.setViewportSize(viewport);
    await openChat(page);
    await composer(page).fill("Keep this draft while HTTP still works.");
    await expect(steer(page)).toBeEnabled();
    server.state.rejectConnections = true;
    server.forceDisconnect();
    const banner = page.locator("[data-vibe64-connection-recovery]");
    await expect(banner).toContainText("Connection lost. Reconnecting automatically.");
    const retry = page.getByRole("button", { name: "Reconnect live updates", exact: true });
    await expect(retry).toBeEnabled();
    const bounds = await touchTarget(retry);
    expect(bounds.width).toBeGreaterThanOrEqual(48);
    expect(bounds.height).toBeGreaterThanOrEqual(48);
    await expect(page.getByRole("button", { name: "Waiting for the connection to recover" })).toBeDisabled();
    await expect.poll(() => server.state.connectionAttempts).toBeGreaterThanOrEqual(2);
    expect((await page.request.get(`${server.url}/api/vibe64/sessions/${server.state.session.sessionId}`)).ok()).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath("disconnected.png") });
    server.state.rejectConnections = false;
    await expect(steer(page)).toBeEnabled();
    await expect(banner).toHaveCount(0);
    await expect(composer(page)).toHaveValue("Keep this draft while HTTP still works.");
    server.progress("Live updates resumed after the forced disconnect.");
    await expect(page.getByText("Live updates resumed after the forced disconnect.", { exact: true })).toBeVisible();
    expect(server.state.messages).toHaveLength(0);
    expect(server.state.interrupts).toBe(0);
  });
}

for (const control of ["indicator", "banner"]) {
  test(`manual reconnect through the ${control} preserves the draft`, async ({ page }) => {
    await openChatOnPageClock(page);
    await composer(page).fill("Reconnect without sending me.");
    await expect(steer(page)).toBeEnabled();
    await forceDisconnectOnPausedClock(page);
    await expect(page.locator("[data-vibe64-connection-recovery]")).toBeVisible();
    const button = control === "indicator"
      ? page.getByRole("button", { name: "Reconnect live updates", exact: true })
      : page.locator("[data-vibe64-connection-recovery]").getByRole("button", { name: "Reconnect", exact: true });
    const attempts = server.state.connectionAttempts;
    server.state.rejectConnections = false;
    // The automatic retry waits on the paused clock: without the click nothing reconnects.
    await expectSteady(() => server.state.connectionAttempts, attempts, 1_500);
    await button.click();
    await expect.poll(() => server.state.connectionAttempts).toBe(attempts + 1);
    await page.clock.resume();
    await expect(steer(page)).toBeEnabled();
    await expect(composer(page)).toHaveValue("Reconnect without sending me.");
    expect(server.state.messages).toHaveLength(0);
    expect(server.state.interrupts).toBe(0);
  });
}

test("a manual reconnect that fails says so while recovery continues", async ({ page }) => {
  await openChatOnPageClock(page);
  await composer(page).fill("Keep me through a failed reconnect.");
  await expect(steer(page)).toBeEnabled();
  await forceDisconnectOnPausedClock(page);
  const banner = page.locator("[data-vibe64-connection-recovery]");
  await expect(banner).toContainText("Connection lost. Reconnecting automatically.");
  const reconnect = banner.getByRole("button", { name: "Reconnect", exact: true });
  const attempts = server.state.connectionAttempts;
  // The automatic retry waits on the paused clock: the attempt and its failure below are the click's.
  await expectSteady(() => server.state.connectionAttempts, attempts, 1_500);
  await reconnect.click();
  await expect.poll(() => server.state.connectionAttempts).toBeGreaterThan(attempts);
  // The refused handshake is reported, not silently replaced by the old notice.
  await expect(banner).toContainText(/Reconnect failed \(.+\)\. Vibe64 keeps trying automatically\. Your draft is kept\./u);
  await expect(reconnect).toBeEnabled();
  server.state.rejectConnections = false;
  await page.clock.resume();
  await expect(steer(page)).toBeEnabled();
  await expect(banner).toHaveCount(0);
  await expect(composer(page)).toHaveValue("Keep me through a failed reconnect.");
  expect(server.state.messages).toHaveLength(0);
  expect(server.state.interrupts).toBe(0);
});

test("failed display refresh does not invalidate a successful provider check", async ({ page }) => {
  server.state.detailHandler = (response) => {
    if (server.state.detailCount > 1) json(response, { ok: false, error: "Display refresh unavailable" }, 503);
    else json(response, server.state.session);
  };
  await openChat(page);
  await composer(page).fill("The provider is verified.");
  await expect(steer(page)).toBeEnabled();
  // The refresh after the check fails at once, in the editor's own words (its own 503, which nothing repeats):
  // Steer stays usable and no warning shows while it comes back and after.
  await expect.poll(() => server.state.detailCount).toBeGreaterThan(1);
  await expectSteady(async () => ({ steer: await steer(page).isEnabled(), warnings: await warning(page).count() }),
    { steer: true, warnings: 0 }, 1_000);
  expect(server.state.checkCount).toBe(1);
});

test("Stop remains available while status recovery is pending", async ({ page }) => {
  server.state.checks.push(busy, busy);
  await openChat(page);
  await expect(warning(page)).toBeVisible();
  await page.getByRole("button", { name: "Stop", exact: true }).click();
  await expect.poll(() => server.state.interrupts).toBe(1);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toHaveCount(0);
  expect(server.state.session.agentSession.turn.active).toBe(false);
});

test("leaving the page cancels retries without interrupting the assistant", async ({ page }) => {
  server.state.checks.push(busy, busy, busy);
  await openChat(page);
  await expect(warning(page)).toBeVisible();
  await page.goto("about:blank");
  const checks = server.state.checkCount;
  await expectSteady(() => server.state.checkCount, checks, 2_000);
  expect(server.state.interrupts).toBe(0);
});

test("navigation and browser history preserve recovery and the draft", async ({ page }) => {
  await openChat(page);
  await composer(page).fill("Keep this through navigation.");
  await expect(steer(page)).toBeEnabled();
  server.state.checks.push(busy, busy);
  server.disconnect();
  await expect(warning(page)).toBeVisible();
  await page.getByRole("link", { name: "Session info", exact: true }).click();
  await expect(page).toHaveURL(`${server.url}${DASHBOARD_PATH}/session`);
  await page.goBack();
  await expect(page).toHaveURL(`${server.url}${DASHBOARD_PATH}/env`);
  await page.goForward();
  await expect(page).toHaveURL(`${server.url}${DASHBOARD_PATH}/session`);
  await expect(steer(page)).toBeEnabled();
  await expect(composer(page)).toHaveValue("Keep this through navigation.");
  expect(server.state.messages).toHaveLength(0);
  expect(server.state.interrupts).toBe(0);
});

test("two browsers recover independently without sending either draft", async ({ page, browser }) => {
  const otherContext = await browser.newContext();
  await suppressAiOnboarding(otherContext);
  const releaseChecks = Promise.withResolvers<void>();
  try {
    const otherPage = await otherContext.newPage();
    otherPage.on("pageerror", (error) => pageErrors.push(error.message));
    await openChat(page);
    await composer(page).fill("First browser draft.");
    await expect(steer(page)).toBeEnabled();
    await openChat(otherPage);
    await composer(otherPage).fill("Second browser draft.");
    await expect(steer(otherPage)).toBeEnabled();
    expect(server.state.checkCount).toBe(2);
    const failAfterBothBrowsersCheck = async (response) => {
      await releaseChecks.promise;
      busy(response);
    };
    server.state.checks.push(failAfterBothBrowsersCheck, failAfterBothBrowsersCheck);
    server.disconnect();
    await expect.poll(() => server.state.checkCount).toBe(4);
    releaseChecks.resolve();
    await Promise.all([expect(warning(page)).toBeVisible(), expect(warning(otherPage)).toBeVisible()]);
    await expect(steer(page)).toBeEnabled();
    await expect(steer(otherPage)).toBeEnabled();
    await expect(composer(page)).toHaveValue("First browser draft.");
    await expect(composer(otherPage)).toHaveValue("Second browser draft.");
    expect(server.state.checkCount).toBe(6);
    expect(server.state.messages).toHaveLength(0);
    expect(server.state.interrupts).toBe(0);
  } finally {
    releaseChecks.resolve();
    await otherContext.close();
  }
});

test("@collaborator-access fallback chat stays usable and personal turns cannot be steered", async ({ page }, info) => {
  server.state.session.agentSession.turn.active = false;
  server.state.session.metadata.assistant_routing = JSON.stringify({ mode: "junior", autoSave: true });
  const shared = { available: true, backupUsed: true, effectiveSelection: { engineId: "opencode", modelId: "glm-4.7" } };
  Object.assign(server.state.assistantAccess, {
    ownerOnly: true, canUse: true, nativeCanUse: false, canUseAny: true, steering: false, currentMode: "junior",
    purposes: { junior: shared, senior: shared, helper: shared, source_explanation: shared, prompt_hint: shared, auto: shared }
  });
  await page.route("**/agent-session", route => route.fulfill({ status: 403, json: {
    ok: false, code: "vibe64_assistant_owner_required", error: "Only the owner can use this connection."
  } }));
  await openChat(page);
  const draft = "Please review the customer layout.";
  await composer(page).fill(draft);
  const send = page.getByRole("button", { name: "Send message", exact: true });
  await expect(send).toBeEnabled();
  const documentStartedAt = await page.evaluate(() => performance.timeOrigin);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    server.state.session.agentSession.turn.active = true;
    Object.assign(server.state.assistantAccess, { canUse: false, steering: true });
    server.publishTurn();
    await expect(composer(page)).toBeDisabled();
    await expect(page.getByText("Only the owner can steer this turn. You can send a message when it finishes.", { exact: true }).last()).toBeVisible();
    await expect(composer(page)).toHaveValue(draft);
    await expect(page.getByRole("button", { name: "Send for approval", exact: true })).toHaveCount(0);
    await expect(page.getByText("Send a request to the owner", { exact: true })).toHaveCount(0);
    expect(server.state.messages).toHaveLength(0);
    await page.screenshot({ path: info.outputPath(`collaborator-blocked-${width}.png`) });
    server.state.session.agentSession.turn.active = false;
    Object.assign(server.state.assistantAccess, { canUse: true, steering: false });
    server.publishTurn();
    await expect(composer(page)).toBeEnabled();
    await expect(composer(page)).toHaveValue(draft);
    await expect(send).toBeEnabled();
    await page.screenshot({ path: info.outputPath(`collaborator-ready-${width}.png`) });
  }
  expect(await page.evaluate(() => performance.timeOrigin)).toBe(documentStartedAt);
  expect(server.state.requests.filter(request => request.includes("message-suggestions"))).toEqual([]);
  await send.click();
  await expect.poll(() => server.state.messages.length).toBe(1);
  // A plain message carries no steering expectation; routing delivers it.
  expect(server.state.messages[0]).toMatchObject({ message: draft });
  expect(server.state.messages[0]).not.toHaveProperty("submissionKind");
  await expect(composer(page)).toHaveValue("");
});

test("goal steering replies appear immediately, preserve the composer and survive reload", async ({ page }) => {
  await openChat(page);
  const replies = ["I am checking the remaining ownership cases.", "Next I will verify recovery without resending."];
  for (const [index, question] of ["Why are you stuck?", "What happens next?"].entries()) {
    await composer(page).fill(question);
    await expect(steer(page)).toBeEnabled();
    await steer(page).click();
    await expect.poll(() => server.state.messages.length).toBe(index + 1);
    await expect(composer(page)).toHaveValue("");
    await composer(page).fill("Keep my next reply draft.");
    await composer(page).evaluate((element: HTMLTextAreaElement) => {
      element.focus();
      element.setSelectionRange(5, 5);
    });
    const at = new Date().toISOString();
    const turn = {
      turnId: `turn-status-${index + 1}`,
      user: { messageId: server.state.messages[index].messageId, role: "user", text: question, at },
      assistant: { messageId: `native-final-${index}`, role: "assistant", text: replies[index], at },
      commentary: [], thinking: []
    };
    server.state.conversationLog.push(turn);
    server.sessionChanged("assistant-response-bundle", { conversationLogPatch: { type: "upsert-turn", turn } });
    await expect(page.getByText(replies[index], { exact: true })).toBeVisible();
    await expect(composer(page)).toHaveValue("Keep my next reply draft.");
    await expect(composer(page)).toBeFocused();
    expect(await composer(page).evaluate((element: HTMLTextAreaElement) => element.selectionStart)).toBe(5);
    await expect(steer(page)).toBeEnabled();
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
  }
  // Native continuation updates execution state separately from the replies.
  server.state.session.agentSession.turn.id = "goal-successor";
  server.publishTurn();
  await expect(steer(page)).toBeEnabled();
  expect(server.state.interrupts).toBe(0);
  await page.reload();
  for (const reply of replies) await expect(page.getByText(reply, { exact: true })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
  await composer(page).fill("Continue with this guidance after reload.");
  await expect(steer(page)).toBeEnabled();
  expect(server.state.messages).toHaveLength(2);
  await expectCanonicalConversation({ sends: 2, connections: 2 });
});

for (const provider of ["codex", "opencode"]) {
test(`${provider} continuation groups saved reasoning rows and follows execution state`, async ({ page }) => {
  server.state.session.agentSession.providerId = provider;
  server.state.session.agentSession.transportId = provider === "codex" ? "codex_app_server" : "opencode_server";
  const at = new Date().toISOString();
  server.state.conversationLog = [{
    turnId: "completed-request",
    user: { role: "user", text: "Complete the plan.", at },
    assistant: { role: "assistant", text: "The first stage is complete.", at }
  }];
  const progress = (index: number) => {
    const turn = {
      turnId: `standalone-progress-${index}`,
      thinking: [{ role: "thinking", text: `Reasoning summary ${index}`, at }]
    };
    server.state.conversationLog.push(turn);
    server.sessionChanged("codex-app-server-live-progress", { conversationLogPatch: { type: "upsert-turn", turn } });
  };
  progress(1);
  progress(2);
  progress(3);
  await openChat(page);
  const groups = page.locator(".assistant-progress");
  const summaries = page.locator(".assistant-progress__message");
  await expect(groups).toHaveCount(1);
  await expect(summaries).toHaveText(["Reasoning summary 2", "Reasoning summary 3"]);
  await composer(page).fill("Keep this draft through continuation.");
  await composer(page).evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(5, 9));
  server.state.session.agentSession.turn.id = "next-native-turn";
  server.publishTurn();
  progress(4);
  await expect(groups).toHaveCount(1);
  await expect(summaries).toHaveText(["Reasoning summary 3", "Reasoning summary 4"]);
  await expect(composer(page)).toBeFocused();
  expect(await composer(page).evaluate((element: HTMLTextAreaElement) => [element.selectionStart, element.selectionEnd])).toEqual([5, 9]);
  server.state.session.agentSession.turn.active = false;
  server.publishTurn();
  await expect(summaries).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Show all 4 progress updates" })).toBeVisible();
  server.state.session.agentSession.turn.active = true;
  server.publishTurn();
  await expect(summaries).toHaveText(["Reasoning summary 3", "Reasoning summary 4"]);
  await expect(composer(page)).toHaveValue("Keep this draft through continuation.");
  await page.reload();
  await expect(groups).toHaveCount(1);
  await expect(summaries).toHaveText(["Reasoning summary 3", "Reasoning summary 4"]);
  expect(server.state.interrupts).toBe(0);
  expect(server.state.messages).toHaveLength(0);
});
}

test("expired archived attachments keep their description and offer no broken download", async ({ page }, info) => {
  server.state.session.agentSession.turn.active = false;
  server.state.conversationLog = [{ turnId: "saved-attachment", user: {
    role: "user", at: new Date().toISOString(), text: "Keep the explanation for [Image #1].",
    attachments: [{ attachmentId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", fileName: "archived-screen.png",
      contentType: "image/png", size: 20, reference: "[Image #1]" }]
  } }];
  const methods: string[] = [];
  await page.route("**/agent-attachments/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa*", async (route) => {
    methods.push(route.request().method());
    await route.fulfill({ status: 410, body: "" });
  });
  await openChat(page);
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 950 });
    await page.getByRole("button", { name: /archived-screen.png/u }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("This attachment is no longer retained.", { exact: false })).toBeVisible();
    await expect(dialog.getByText("archived-screen.png", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("link", { name: "Download", exact: true })).toHaveCount(0);
    await expect(dialog.locator("img")).toHaveCount(0);
    await page.screenshot({ path: info.outputPath(`attachment-expired-${width}.png`) });
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.getByText("Keep the explanation for", { exact: false })).toBeVisible();
  }
  expect(methods).toEqual(["HEAD", "HEAD"]);
});

test("reduced motion keeps Vuetify's indeterminate progress moving and still ends other animation", async ({ page }) => {
  // The browser tests ask for reduced motion. Vibe64's own stylesheet over Vuetify's progress styles, as the app loads them.
  const css = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
  await page.setContent(`<style>${[
    "node_modules/vuetify/lib/components/VProgressLinear/VProgressLinear.css",
    "node_modules/vuetify/lib/components/VProgressCircular/VProgressCircular.css",
    "src/styles/vibe64-m3.css"
  ].map(css).join("\n")}
  @keyframes other-spin { to { rotate: 1turn; } }
  .other { animation: other-spin 1s linear infinite; }</style>
  <div class="v-progress-linear v-progress-linear--active"><div class="v-progress-linear__indeterminate"><div class="v-progress-linear__indeterminate long"></div></div></div>
  <div class="v-progress-circular v-progress-circular--indeterminate v-progress-circular--visible"><svg viewBox="0 0 24 24"><circle class="v-progress-circular__overlay" cx="12" cy="12" r="10" /></svg></div>
  <div class="other"></div>`);
  const motion = await page.evaluate(() => Object.fromEntries([
    [".v-progress-linear__indeterminate", "linear"],
    [".v-progress-circular svg", "spinner"],
    [".v-progress-circular__overlay", "arc"],
    [".other", "other"]
  ].map(([selector, name]) => {
    const style = getComputedStyle(document.querySelector(selector)!);
    return [name, {
      seconds: style.animationDuration.split(",").map((duration) => Number.parseFloat(duration)),
      runs: style.animationIterationCount
    }];
  })));
  for (const name of ["linear", "spinner", "arc"]) {
    expect(motion[name].runs, name).toMatch(/^infinite(?:, infinite)*$/u);
    expect(Math.min(...motion[name].seconds), name).toBeGreaterThan(0.1);
  }
  expect(motion.other.runs).toBe("1");
  expect(motion.other.seconds[0]).toBeLessThan(0.001);
});

test("reasoning dots animate only for the confirmed phase", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  Object.assign(server.state.session.agentSession.turn, { phase: "reasoning" });
  await openChat(page);
  const dots = page.locator(".studio-autopilot__reasoning-dots:visible");
  await expect(dots).toBeVisible();
  // The second and third dots each run an animation of their own that moves only their opacity.
  const runningDotAnimations = () => dots.evaluate((element) => element.getAnimations({ subtree: true })
    .filter((animation) => animation.playState === "running" && Number(animation.currentTime) > 0)
    .map((animation) => [...new Set((animation.effect as KeyframeEffect).getKeyframes().flatMap((frame) => Object.keys(frame))
      .filter((key) => !["offset", "computedOffset", "easing", "composite"].includes(key)))].sort().join(",")));
  await expect.poll(runningDotAnimations).toEqual(["opacity", "opacity"]);
  await page.screenshot({ path: info.outputPath("reasoning-dots.png") });
  await page.emulateMedia({ reducedMotion: "reduce" });
  // Reduced motion stops them and shows all three dots.
  await expect.poll(() => dots.locator(".studio-autopilot__reasoning-dot").evaluateAll((elements) => elements.map((element) =>
    `${getComputedStyle(element).animationName} ${getComputedStyle(element).opacity}`))).toEqual(["none 1", "none 1", "none 1"]);
  expect(await runningDotAnimations()).toEqual([]);
  Object.assign(server.state.session.agentSession.turn, { phase: "tool" });
  server.publishTurn();
  await expect(dots).toHaveCount(0);
});

test.describe("a turn interruption", () => {
  // A viewer in Perth reads the server's 04:18 UTC on their own clock.
  test.use({ timezoneId: "Australia/Perth", locale: "en-GB" });

  test("an unexpected end shows in red in the chat's history on the viewer's clock, and stays there after reload", async ({ page }, info) => {
    server.state.session.agentSession.turn.active = false;
    const interruption = (turnId: string, at: string, entry: Record<string, unknown>, text: string) => ({ turnId,
      system: { role: "system", at, messageId: `vibe64-turn-interrupted:${turnId}:${entry.outcome}`, text },
      metadata: { vibe64TurnInterruption: entry } });
    server.state.conversationLog = [
      { turnId: "asked", user: { role: "user", at: "2026-11-24T04:10:00.000Z", text: "Fix the failing check." } },
      interruption("crashed", "2026-11-24T04:18:30.000Z",
        { cause: "crash", at: "2026-11-24T04:18:05.000Z", outcome: "resumed", crashMessage: "read ECONNRESET" },
        "Vibe64 crashed at 04:18 UTC: read ECONNRESET.\nResumed after Vibe64 restarted at 04:18 UTC."),
      interruption("crashed-again", "2026-11-24T04:21:00.000Z", { cause: "crash", at: "2026-11-24T04:20:40.000Z", outcome: "loop" },
        "Vibe64 restarted at 04:20 UTC (the server stopped unexpectedly).\nNot resumed: stopped: Vibe64 stopped unexpectedly three times in a row while it ran.")
    ];
    await openChat(page);
    const entries = page.locator(".vibe64-turn-interruption");
    const expectEntries = async () => {
      await expect(entries).toHaveCount(2);
      // Each entry ends with Report a problem, which reports it with this chat.
      await expect(entries.nth(0)).toHaveText(/^\s*Vibe64 crashed at 12:18: read ECONNRESET\.\s*Resumed after Vibe64 restarted at 12:18\.\s*Report a problem\s*$/u);
      // A request's red entry names no control (only a goal's keeps its Continue): the person's next message goes on.
      await expect(entries.nth(1)).toHaveText(new RegExp("^\\s*Vibe64 restarted at 12:20 \\(the server stopped unexpectedly\\)\\.\\s*" +
        "Not resumed: stopped: Vibe64 stopped unexpectedly three times in a row while it ran\\.\\s*Report a problem\\s*$", "u"));
      for (const index of [0, 1]) {
        // The theme's error colour, as a note in the history rather than an alert that interrupts a screen reader.
        await expect(entries.nth(index)).toHaveClass(/\btext-error\b/u);
        await expect(entries.nth(index)).toHaveAttribute("role", "note");
      }
    };
    await expectEntries();
    await page.screenshot({ path: info.outputPath("turn-interruptions.png") });
    await page.reload();
    await expect(composer(page)).toBeVisible();
    await expectEntries();

    // Report a problem from an entry gathers this session's report with its chat ticked in.
    const collected: Record<string, unknown>[] = [];
    await page.route(/\/api\/app\/[^/]+\/vibe64\/problem-report$/u, async (route) => {
      collected.push(route.request().postDataJSON());
      await route.fulfill({ json: { ok: true, draftId: "interruption-draft", delivery: null, bundle: {
        schema: "vibe64.problem-report.v1", createdAt: "2026-11-24T04:30:00.000Z", place: { page: "Env", route: "/env" },
        reporter: { username: "local", role: "owner" }, client: { errors: [] }, server: { crashes: [] }, versions: {},
        chat: { kind: "main", id: "", messages: [] }, masking: { rules: "v1", hidden: 0 } } } });
    });
    await entries.nth(0).getByRole("button", { name: "Report a problem", exact: true }).click();
    const report = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Report a problem" }) });
    await expect(report.getByRole("checkbox", { name: "Include the messages of the chat I was in" })).toBeChecked();
    await expect(report.locator("li").filter({ hasText: "Chat messages:" })).toContainText("0 messages");
    expect(collected).toHaveLength(1);
    expect(collected[0]).toMatchObject({ sessionId: server.state.session.sessionId, chat: { kind: "main" }, includeChat: true });
    await report.getByRole("button", { name: "Close Report a problem" }).click();
    await expect(report).toBeHidden();
  });

  test("a planned restart the work carried on through shows as one green informational line, not a red entry", async ({ page }, info) => {
    server.state.session.agentSession.turn.active = false;
    const carriedOn = (turnId: string, at: string, entry: Record<string, unknown>, text: string) => ({ turnId,
      system: { role: "system", at, messageId: `vibe64-turn-interrupted:${turnId}:resumed`, text },
      metadata: { vibe64TurnInterruption: { outcome: "resumed", ...entry } } });
    server.state.conversationLog = [
      { turnId: "asked", user: { role: "user", at: "2026-11-24T04:10:00.000Z", text: "Keep going until every check passes." } },
      carriedOn("updated", "2026-11-24T04:18:30.000Z", { cause: "update", at: "2026-11-24T04:18:05.000Z", goal: true },
        "Vibe64 was updated at 04:18 UTC; the goal carried on."),
      carriedOn("restarted", "2026-11-24T04:21:00.000Z", { cause: "restart", at: "2026-11-24T04:20:40.000Z", goal: true, newConnection: true },
        "Vibe64 was restarted at 04:20 UTC; the goal carried on with the AI account connected now.")
    ];
    await openChat(page);
    const entries = page.locator(".vibe64-turn-interruption");
    const expectLines = async () => {
      await expect(entries).toHaveCount(2);
      await expect(entries.nth(0)).toHaveText(/^\s*Vibe64 was updated at 12:18; the goal carried on\.\s*$/u);
      await expect(entries.nth(1)).toHaveText(/^\s*Vibe64 was restarted at 12:20; the goal carried on with the AI account connected now\.\s*$/u);
      for (const index of [0, 1]) {
        // The theme's success colour, one line, as a note in the history: nothing went wrong.
        await expect(entries.nth(index)).toHaveClass(/\btext-success\b/u);
        await expect(entries.nth(index)).not.toHaveClass(/\btext-error\b/u);
        await expect(entries.nth(index)).toHaveAttribute("role", "note");
        await expect(entries.nth(index).locator("p")).toHaveCount(1);
        // Nothing went wrong, so nothing to report.
        await expect(entries.nth(index).getByRole("button", { name: "Report a problem" })).toHaveCount(0);
      }
    };
    await expectLines();
    await page.screenshot({ path: info.outputPath("turn-carried-on.png") });
    await page.reload();
    await expect(composer(page)).toBeVisible();
    await expectLines();
  });
});
