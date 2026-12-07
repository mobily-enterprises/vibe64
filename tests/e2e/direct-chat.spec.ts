import { expect, test, type Locator, type Page, type Request, type Route } from "@playwright/test";
import { expectSteady, openMenu } from "./support/settled-ui";
import { materialSymbols } from "@jskit-ai/material-web/client/symbols";
import { icons } from "../../src/theme/icons.js";

import { assistantStatusServer, relayConversation } from "./support/assistant-status-server";

import {
  BASE_URL,
  DASHBOARD_PATH,
  DEVELOPMENT_PATH,
  sessionRuntimeRoot,
  readyProjectSelectionPayload
} from "./support/base-shell-data";
import {
  mockProjectGateReady
} from "./support/base-shell-mocks";
import {
  routeApiEndpoint
} from "./support/base-shell/http";
import { GENESIS_MASTER_PASS, GENESIS_PASSES, GENESIS_UI_MASTERCLASS_PASS } from "../fixtures/genesisPasses.js";
import { suppressAiOnboarding } from "./support/suppressAiOnboarding";
import { touchTarget } from "./support/touch-target";
import { atOtherWidths, expectUsable } from "./support/other-widths";
import { AppError } from "@jskit-ai/kernel/server/runtime";

test.beforeEach(({ page }) => suppressAiOnboarding(page));

const ASSISTANT_CATALOG = {
  ok: true,
  engines: [{
    schema: "vibe64.assistant-capabilities.v1", revision: `sha256:${"a".repeat(64)}`,
    engineId: "codex", label: "Codex", transportId: "codex_app_server", health: { status: "ready" },
    agents: [{ id: "codex", label: "Codex", mode: "primary" }],
    defaults: { agentId: "codex", modelProviderId: "openai", modelId: "gpt-5.5", variantId: "high" },
    modelProviders: [{ id: "openai", label: "OpenAI", connected: true, connectionStatus: "connected",
      models: [{ id: "gpt-5.5", label: "GPT-5.5", status: "available", variants: [{ id: "low", label: "Low" }, { id: "high", label: "High" }] }] }]
  }]
};
const SESSION_ID = "direct-chat-session";
// A chat's saved choices beside its mode: Automatically save changes on, the default.
const SAVE_DEFAULTS = { autoSave: true };
const SCROLL_TEST_COPY = "A deliberately detailed update keeps the conversation tall enough to exercise the real overflow container.";

// The page's HTTP stays mocked; its chat uses the real conversation owner for
// the page's session. With a temporary engine, that owner also serves Temporary
// AI: the page reaches its temporary conversations through the same relay. On a
// Colleague host, that server also serves its real Colleague: the page reads
// Colleague's conversation through the relay and subscribes to it over the
// shared realtime socket, as a composed host serves it. Its model is a fixed
// reply in this process.
type HintRealtime = Awaited<ReturnType<typeof assistantStatusServer>> & Awaited<ReturnType<typeof relayConversation>>;
const hintTest = test.extend<{
  temporaryEngineId: "codex" | null;
  colleagueHost: boolean;
  hintRealtime: HintRealtime;
}>({
  temporaryEngineId: [null, { option: true }],
  colleagueHost: [false, { option: true }],
  hintRealtime: [async ({ page, temporaryEngineId, colleagueHost }, use) => {
    const realtime = await assistantStatusServer({ session: directSession(), temporaryEngineId, colleague: colleagueHost });
    const restoreModel = colleagueHost ? answerColleagueModel() : () => {};
    try {
      const relay = await relayConversation(page, realtime);
      await use(Object.assign(realtime, relay));
    } finally {
      restoreModel();
      await realtime.close();
    }
  }, { auto: true }]
});
const temporaryTest = hintTest.extend({ temporaryEngineId: "codex" });
const colleagueHostTest = hintTest.extend({ colleagueHost: true });

// The status server's Colleague streams from a model at colleague.invalid. Its
// requests are answered here, in this process, with one short reply, so none
// leaves it; every other request is the original fetch's.
function answerColleagueModel(reply = "Looking now.") {
  const original = globalThis.fetch;
  const frame = (delta: Record<string, unknown>, finishReason: string | null = null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(input instanceof Request ? input.url : String(input)).origin !== "http://colleague.invalid") return original(input, init);
    return new Response(frame({ role: "assistant", content: reply }) + frame({}, "stop"), { headers: { "content-type": "text/event-stream" } });
  };
  return () => { globalThis.fetch = original; };
}

// A composed host's assistant settings: the workspace's shared Colleague name,
// and each person's Colleague and coding voice preferences, which its Colleague
// loads before it opens voice.
async function mockColleagueHostSettings(page: Page) {
  const preferences: Record<string, Record<string, unknown>> = {
    colleague: { avatar: "merc", readAloud: false, avatarVisible: true },
    coding: { avatar: "yu", readAloud: true, avatarVisible: true }
  };
  await page.route("**/api/auth/assistant-settings", route => fulfillJson(route, { ok: true, canEdit: true, settings: { colleagueName: "Colleague" } }));
  await page.route("**/api/auth/assistant-settings/personal/*", route => fulfillJson(route, { ok: true, canEdit: true,
    settings: preferences[new URL(route.request().url()).pathname.split("/").at(-1) || ""] }));
}

// Colleague's open surface: below 600px a full-screen dialog, from 600px a
// 380px drawer at the right edge, beside the page.
function colleaguePanel(page: Page, width: number) {
  return width < 600
    ? page.getByRole("dialog", { name: "Colleague conversation", exact: true })
    : page.locator(".v-navigation-drawer--active").filter({ has: page.locator(".vibe64-colleague") });
}

// A microphone that records silence, so a recording opens without a device.
async function fakeMicrophone(page: Page) {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const audio = new AudioContext({ sampleRate: 16000 });
      const output = audio.createMediaStreamDestination();
      const track = output.stream.getAudioTracks()[0];
      const stop = track.stop.bind(track);
      track.stop = () => { stop(); void audio.close(); };
      return output.stream;
    };
  });
}

// Colleague's voice socket, as the host's speech service speaks it: ready, each
// heartbeat answered, and fixed words for each recording.
async function routeColleagueVoice(page: Page) {
  await page.routeWebSocket("**/api/vibe64/colleague/voice/ws", socket => {
    socket.send(JSON.stringify({ type: "voice.ready" }));
    socket.onMessage(message => {
      if (typeof message !== "string") return;
      const control = JSON.parse(message);
      if (control.type === "ping") socket.send(JSON.stringify({ type: "pong", turnId: control.turnId }));
      if (control.type === "listen.start") socket.send(JSON.stringify({ type: "transcript.partial", turnId: control.turnId, text: "Please inspect" }));
      if (control.type === "listen.stop") socket.send(JSON.stringify({ type: "transcript.final", turnId: control.turnId, text: "Please inspect this project." }));
    });
  });
}

const sessionChat = (page: Page) => page.getByRole("region", { name: "Session chat" });

async function openTemporaryAiWorkspace(page: Page) {
  await expect(sessionChat(page)).toBeVisible();
  const expandedAction = page.getByRole("button", {
    name: /^Open temporary AI(?::|$)/u
  });
  if (await expandedAction.isVisible()) {
    await expandedAction.click();
    return;
  }
  await page.getByRole("button", { name: /^Session actions(?::|$)/u }).click();
  await page.locator("[data-vibe64-temporary-ai-action]").click();
}

// A behaviour that ran in full at several widths runs once, at one of them, and checks at each of its other widths
// (the shared helpers in ./support/other-widths) what that width changes. Each width keeps the test's own size.
function widthOf(width: number, height: number) {
  return { name: `${width}px`, width, height };
}
type Width = ReturnType<typeof widthOf>;

// The selected session's chat: its header, conversation and composer.
const CHAT_PANEL = ".studio-autopilot__chat-panel";

test.describe("direct chat", () => {
  for (const engineId of ["codex", "claude", "opencode"]) {
    hintTest(`@provider-usage shows compact balances and follows provider handoffs with ${engineId}`, async ({ page, hintRealtime }) => {
      await mockDirectChat(page);
      const selection = { engineId, modelProviderId: "deepseek", modelId: "deepseek-flash" };
      const session = { ...directSession(), assistantSelection: selection };
      session.agentSession.providerId = engineId;
      let usage: Record<string, unknown> = { status: "available", ...selection, providerLabel: "DeepSeek",
        balances: [{ currency: "USD", amount: "12.40" }], windows: [], checkedAt: Date.now(),
        managementUrl: "https://platform.deepseek.com/top_up" };
      await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}`, route => fulfillJson(route, { ok: true, ...session }));
      await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/agent-session`, route => fulfillJson(route, { ok: true, ...session.agentSession }));
      await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/agent-plan-usage`, route => fulfillJson(route, { ok: true, ...usage }));
      await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
      await expect(page.getByLabel("Message AI assistant")).toBeEnabled({ timeout: 30_000 });
      const balance = page.getByRole("button", { name: "DeepSeek balance remaining: $12.40", exact: true });
      for (const width of [390, 768, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        await expect(balance).toHaveText("$12.40");
        const row = page.locator(".studio-autopilot__composer-actions:visible");
        const centers = await row.locator("button:visible").evaluateAll(buttons => buttons.map(button => {
          const { y, height } = button.getBoundingClientRect(); return y + height / 2;
        }));
        expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(2);
        expect(await row.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
        await balance.click();
        await expect(page.getByText("DeepSeek balance", { exact: true })).toBeVisible();
        await expect(page.getByText(/USD balance remaining: \$12.40\./)).toBeVisible();
        await expect(page.getByRole("link", { name: "Usage details" })).toHaveAttribute("href", "https://platform.deepseek.com/top_up");
        const details = page.locator(".v-overlay__content").filter({ has: page.getByText("DeepSeek balance", { exact: true }) });
        await expect(details.getByRole("button", { name: "Refresh", exact: true })).toHaveCount(0);
        if (engineId === "codex") await page.screenshot({ path: test.info().outputPath(`balance-${width}.png`) });
        await page.keyboard.press("Escape");
        await expect(balance).toBeFocused();
      }
      usage = { ...usage, balances: [{ currency: "USD", amount: "12.10" }] };
      hintRealtime.sessionChanged("agent-plan-usage", { sessionId: SESSION_ID });
      await expect(page.getByRole("button", { name: "DeepSeek balance remaining: $12.10", exact: true })).toBeVisible();
      usage = { status: "unavailable", ...selection, windows: [] };
      hintRealtime.sessionChanged("agent-plan-usage", { sessionId: SESSION_ID });
      await expect(page.locator(".agent-plan-usage")).not.toBeVisible();
      selection.modelProviderId = "zai-coding-plan";
      selection.modelId = "glm-5.3";
      usage = { status: "available", ...selection, providerLabel: "GLM", checkedAt: Date.now(),
        windows: [{ id: "0", windowDurationMins: 10080, remainingPercent: 68 }], managementUrl: "https://z.ai/subscribe" };
      hintRealtime.sessionChanged("session-assistant-selection-updated", { sessionId: SESSION_ID });
      await page.setViewportSize({ width: 390, height: 844 });
      const quota = page.getByRole("button", { name: "Weekly GLM allowance remaining: 68%", exact: true });
      await expect(quota).toHaveText("68%");
      await quota.click();
      await expect(page.getByText("GLM plan allowance", { exact: true })).toBeVisible();
      await expect(page.getByRole("link", { name: "Usage details" })).toHaveAttribute("href", "https://z.ai/subscribe");
      await page.keyboard.press("Escape");
      selection.modelProviderId = "zai";
      usage = { status: "available", ...selection, providerLabel: "GLM", checkedAt: Date.now(),
        balances: [{ currency: "USD", amount: "8.20" }], windows: [], managementUrl: "https://z.ai/manage-apikey/billing" };
      hintRealtime.sessionChanged("session-assistant-selection-updated", { sessionId: SESSION_ID });
      const glmBalance = page.getByRole("button", { name: "GLM balance remaining: $8.20", exact: true });
      for (const width of [390, 768, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        await expect(glmBalance).toHaveText("$8.20");
        await expect(quota).not.toBeVisible();
        await glmBalance.click();
        await expect(page.getByText("GLM balance", { exact: true })).toBeVisible();
        await expect(page.getByRole("link", { name: "Usage details" })).toHaveAttribute("href", "https://z.ai/manage-apikey/billing");
        if (engineId === "codex") await page.screenshot({ path: test.info().outputPath(`glm-balance-${width}.png`) });
        await page.keyboard.press("Escape");
      }
    });
  }

  for (const temporary of [false, true]) {
    (temporary ? temporaryTest : hintTest)(`@attachment-batch queues six files and completes without retries in ${temporary ? "temporary" : "main"} chat`, async ({ page }, testInfo) => {
      const release = Promise.withResolvers<void>();
      const received: string[] = [];
      const names = [
        "bookings.HTML", "customers.csv", "daycare_bookings.HTML",
        "pet_notes.HTML", "products.csv", "staff.csv"
      ];
      await mockDirectChat(page, { temporaryOwner: temporary });
      await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/agent-attachments`, async route => {
        const form = await new globalThis.Response(route.request().postDataBuffer(), {
          headers: { "Content-Type": route.request().headers()["content-type"] }
        }).formData();
        const file = form.get("file") as File;
        received.push(file.name);
        if (received.length === 1) await release.promise;
        await fulfillJson(route, {
          ok: true,
          attachmentId: `attachment-${received.length}`,
          fileName: file.name,
          path: `/tmp/vibe64-attachments/${file.name}`,
          size: file.size
        });
      });
      try {
        await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
        if (temporary) await openTemporaryAiWorkspace(page);
        const workspace = page.getByRole("region", {
          name: temporary ? "Temporary AI workspace" : "Session chat",
          exact: true
        });
        const input = workspace.getByLabel(temporary ? "Message temporary AI" : "Message AI assistant");
        const send = workspace.getByRole("button", { name: "Send message", exact: true });
        await input.fill("These are the files.");
        if (!temporary) await workspace.getByRole("button", { name: "Add to message", exact: true }).click();
        const chooser = page.waitForEvent("filechooser");
        await page.getByRole("button", { name: "Attach files", exact: true }).click();
        await (await chooser).setFiles(names.map(name => ({
          name, mimeType: "text/plain", buffer: Buffer.from(`Contents of ${name}`)
        })));
        const queue = workspace.getByRole("region", { name: "Message attachments" });
        await expect(queue.locator(".assistant-attachment-queue__item")).toHaveCount(6);
        await expect(queue.locator(".assistant-attachment-queue__item--queued")).toHaveCount(5);
        await expect.poll(() => received.length).toBe(1);
        await expect(input).toBeEnabled();
        await expect(send).toBeDisabled();
        release.resolve();
        await expect(queue.locator(".assistant-attachment-queue__item--ready")).toHaveCount(6);
        await expect(queue).toContainText("6 of 6 ready");
        await expect(queue.getByRole("button", { name: /^Retry / })).toHaveCount(0);
        await expect(send).toBeEnabled();
        await expect(input).toHaveValue(/These are the files\./);
        expect(received).toEqual(names);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`six-uploads-${temporary ? "temporary" : "main"}.png`) });
      } finally {
        release.resolve();
      }
    });
  }

  temporaryTest("@temporary-delivery shows the message before startup and uses shared failure actions to retry it once", async ({ page, hintRealtime }) => {
    const startup = Promise.withResolvers<void>();
    const captured = hintRealtime.temporary!.captured;
    const message = "Explain the ongoing work.";
    // The first native start waits, then rejects before the message reaches the
    // AI. Routing keeps a native rejection's code, and the shared composer shows
    // a coded rejection as failed (genesis/program/conversation/direct-chat.md).
    captured.beforeNativeTurn = async (turn) => {
      if (turn !== 1) return;
      await startup.promise;
      throw Object.assign(new Error("Assistant could not start."), {
        code: "conversation_busy", statusCode: 409, delivery: "not-sent"
      });
    };
    await mockDirectChat(page, { temporaryOwner: true });
    try {
      await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
      await openTemporaryAiWorkspace(page);
      const workspace = page.getByRole("region", { name: "Temporary AI workspace", exact: true });
      const input = workspace.getByLabel("Message temporary AI");
      await input.fill(message);
      await workspace.getByRole("button", { name: "Send message", exact: true }).click();
      await expect(workspace.getByText(message, { exact: true })).toHaveCount(1);
      await expect(workspace.locator(".assistant-composer-support__assistant-status")).toHaveText("Sending to assistant…");
      await expect(workspace.getByText("AI is working…", { exact: true })).not.toBeVisible();
      await expect(workspace.getByText("Ask a focused question or investigate a problem without adding it to the main conversation.")).not.toBeVisible();
      await expect.poll(() => captured.temporaryTurns.length).toBe(1);
      await expect(workspace.getByText(message, { exact: true })).toHaveCount(1);
      await expect(workspace.locator(".assistant-composer-support__assistant-status")).toHaveText("Sending to assistant…");
      startup.resolve();
      await expect(workspace.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
      await expect(workspace.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
      await expect(workspace.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
      await expect(workspace.getByText("Failed: Assistant could not start.", { exact: true })).toHaveCount(1);
      await input.fill("Keep this newer draft.");
      await workspace.getByRole("button", { name: "Retry", exact: true }).click();
      await expect(workspace.getByText("Temporary recovery complete.", { exact: true })).toBeVisible();
      await expect(workspace.getByText(message, { exact: true })).toHaveCount(1);
      await expect(workspace.getByRole("button", { name: "Retry", exact: true })).not.toBeVisible();
      await expect(input).toHaveValue("Keep this newer draft.");
      expect(captured.temporaryTurns).toHaveLength(2);
      // Retry resends the original message; the chat's saved draft is the newer one.
      const [first, retry] = captured.temporaryTurns as Array<Record<string, any>>;
      expect(retry).toEqual({ ...first, presentation: { ...first.presentation, draft: "Keep this newer draft." } });
    } finally {
      startup.resolve();
    }
  });

  // Restoration starts when the session is available, without waiting for the
  // main assistant's preparation (genesis/program/conversation/temporary-assistance.md).
  hintTest("@startup-restoration restores during main preparation and handles contention without replacing main chat", async ({ page }) => {
    const preparation = Promise.withResolvers<void>();
    const events: string[] = [];
    await mockDirectChat(page);
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/agent-session`, async route => {
      events.push("preparing");
      await preparation.promise;
      events.push("ready");
      await fulfillJson(route, { ok: true, ...directSession().agentSession });
    });
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/temporary-conversations`, async route => {
      if (!events.includes("busy")) {
        events.push("busy");
        await route.fulfill({ status: 409, json: {
          ok: false, code: "vibe64_agent_write_mode_busy", retryable: true,
          error: "The assistant is busy. Try again shortly."
        } });
      } else {
        await fulfillJson(route, { ok: true, conversations: [] });
        events.push("restored");
      }
    });
    try {
      await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
      await expect.poll(() => events.filter(event => event !== "preparing")).toEqual(["busy", "restored"]);
      expect(events).toContain("preparing");
      expect(events).not.toContain("ready");
      await expect(page.getByLabel("Message AI assistant")).toBeVisible();
      await expect(page.getByRole("region", { name: "Temporary AI workspace", exact: true })).not.toBeVisible();
      await expect(page.getByText(/Temporary chats could not be restored:/)).not.toBeVisible();
      preparation.resolve();
      await expect.poll(() => events.at(-1)).toBe("ready");
      await expect(page.getByLabel("Message AI assistant")).toBeVisible();
      await expect(page.getByRole("region", { name: "Temporary AI workspace", exact: true })).not.toBeVisible();
      await expect(page.getByText(/Temporary chats could not be restored:/)).not.toBeVisible();
      expect(events.filter(event => event === "busy" || event === "restored")).toEqual(["busy", "restored"]);
    } finally {
      preparation.resolve();
    }
  });

  // The mouse drags the divider from the default width both ways, as a person
  // does; the minimum-width test below starts at the limit, so it cannot show
  // a drag that changes nothing.
  hintTest("@chat-resize-drag widens and narrows the chat by dragging the divider and keeps the width", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const agentTurn = { active: false, id: "", state: "idle" };
    await mockDirectChat(page, { agentTurn });
    const session = { ...directSession({ agentTurn }), assistantSelection: { engineId: "codex" } };
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}`, route => fulfillJson(route, { ok: true, ...session }));
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/agent-session`, route => fulfillJson(route, {
      ok: true, ...session.agentSession
    }));
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
    const chat = page.getByRole("region", { name: "Session chat", exact: true });
    const separator = page.getByRole("separator", { name: "Resize chat" });
    await expect(separator).toHaveAttribute("aria-valuenow", "512");
    await expect.poll(async () => (await chat.boundingBox())!.width).toBe(512);
    const savedWidth = () => page.evaluate(() => JSON.parse(localStorage.getItem("vibe64:studio-chat-column-width")!));
    for (const [dx, width] of [[120, 632], [-200, 432]]) {
      const handle = (await separator.boundingBox())!;
      const x = handle.x + handle.width / 2;
      const y = handle.y + handle.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + dx, y, { steps: 8 });
      await page.mouse.up();
      await expect(separator).toHaveAttribute("aria-valuenow", String(width));
      await expect.poll(async () => (await chat.boundingBox())!.width).toBe(width);
      expect(await savedWidth()).toBe(width);
    }
    await page.reload();
    await expect(separator).toHaveAttribute("aria-valuenow", "432");
    await expect.poll(async () => (await chat.boundingBox())!.width).toBe(432);
  });

  hintTest("@chat-minimum-width keeps Send on the toolbar row at the resize limit", async ({ page, hintRealtime }, testInfo) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.addInitScript(() => {
      if (localStorage.getItem("vibe64:studio-chat-column-width") === null) {
        localStorage.setItem("vibe64:studio-chat-column-width", "200");
      }
    });
    const agentTurn = { active: false, id: "", state: "idle" };
    await mockDirectChat(page, { agentTurn });
    const session = { ...directSession({ agentTurn }), assistantSelection: { engineId: "codex" } };
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}`, route => fulfillJson(route, { ok: true, ...session }));
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/agent-session`, route => fulfillJson(route, {
      ok: true, ...session.agentSession
    }));
    hintRealtime.state.goal = codexGoalView(null);
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/agent-plan-usage`, route => fulfillJson(route, {
      ok: true, status: "available", windows: [{ windowDurationMins: 10080, remainingPercent: 100 }]
    }));
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
    const input = page.getByLabel("Message AI assistant");
    await expect(input).toBeVisible();
    await expect(page.getByRole("button", { name: "Set goal", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Weekly Codex allowance remaining: 100%", exact: true })).toBeVisible();
    await input.fill("Keep this draft while resizing");
    const separator = page.getByRole("separator", { name: "Resize chat" });
    await expect(separator).toHaveAttribute("aria-valuenow", "320");
    await expect(page.getByRole("button", { name: "Send message", exact: true })).toBeEnabled();
    const handle = await separator.boundingBox();
    await page.mouse.move(handle!.x + handle!.width / 2, handle!.y + 100);
    await page.mouse.down();
    await page.mouse.move(10, handle!.y + 100, { steps: 5 });
    await page.mouse.up();
    await expect(separator).toHaveAttribute("aria-valuenow", "320");
    const chat = page.getByRole("region", { name: "Session chat", exact: true });
    await expect.poll(async () => (await chat.boundingBox())!.width).toBe(320);
    const chatBounds = await chat.boundingBox();
    const divider = await separator.boundingBox();
    expect(chatBounds!.x + chatBounds!.width).toBeLessThanOrEqual(divider!.x + 1);
    for (const selector of [".studio-autopilot__session-header", ".studio-autopilot__composer", ".studio-autopilot__composer-actions"]) {
      const element = chat.locator(selector);
      const box = await element.boundingBox();
      expect(box!.x + box!.width).toBeLessThanOrEqual(divider!.x + 1);
      expect(await element.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    }
    for (const active of [false, true]) {
      if (active) {
        hintRealtime.state.goal = codexGoalView({ id: "goal-resize", objective: "Review the changes", status: "active", timeUsedSeconds: 73056 });
        Object.assign(agentTurn, { active: true, id: "resize-turn", state: "inProgress" });
        hintRealtime.state.session.agentSession.turn = { ...agentTurn };
        await page.reload();
        await expect(page.getByRole("button", { name: "Goal running", exact: true })).toBeVisible();
        await expect(chat.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
        await input.fill("Keep this draft while resizing");
      }
      const actions = chat.locator(".studio-autopilot__composer-actions");
      await expect(chat.getByRole("button", { name: "Stop", exact: true })).toHaveCount(active ? 1 : 0);
      await expect.poll(() => actions.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await expect.poll(() => actions.evaluate(node => {
        const buttons = [...node.querySelectorAll("button")].filter(button => button.offsetWidth);
        const centers = buttons.map(button => {
          const rect = button.getBoundingClientRect();
          return rect.y + rect.height / 2;
        });
        return Math.max(...centers) - Math.min(...centers);
      })).toBeLessThanOrEqual(1);
      await page.screenshot({ path: testInfo.outputPath(active ? "minimum-chat-working.png" : "minimum-chat-idle.png"), animations: "disabled" });
    }
    await expect(input).toHaveValue("Keep this draft while resizing");
    await separator.press("End");
    await expect.poll(async () => (await chat.boundingBox())!.width)
      .toBe(Number(await separator.getAttribute("aria-valuemax")));
    await separator.press("Home");
    await expect.poll(async () => (await chat.boundingBox())!.width).toBe(320);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("vibe64:studio-chat-column-width")!))).toBe(320);
    await page.reload();
    await expect(separator).toHaveAttribute("aria-valuenow", "320");
    await expect.poll(async () => (await chat.boundingBox())!.width).toBe(320);
    for (const viewportWidth of [981, 980, 390]) {
      await page.setViewportSize({ width: viewportWidth, height: 900 });
      await expect.poll(() => chat.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await expect(chat.locator(".studio-autopilot__composer-delivery")).toBeVisible();
      if (viewportWidth > 980) {
        await expect.poll(async () => (await chat.locator(".studio-autopilot__composer-actions").boundingBox())!.height)
          .toBe((await chat.locator(".studio-autopilot__composer-delivery").boundingBox())!.height);
      } else {
        await expect(separator).toBeHidden();
        await expect.poll(async () => (await chat.boundingBox())!.width).toBeLessThanOrEqual(viewportWidth);
      }
    }
  });

  hintTest("@compact-composer keeps menus and delivery in one row and preserves recovery drafts", async ({ page, hintRealtime }) => {
    const messages = hintRealtime.state.messages;
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await mockDirectChat(page, { agentTurn: { active: false, status: "observation_lost" } });
    const session = {
      ...directSession({ agentTurn: { active: false, status: "observation_lost" } }),
      assistantSelection: { engineId: "codex" }
    };
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}`, route => fulfillJson(route, { ok: true, ...session }));
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/agent-session`, route => fulfillJson(route, { ok: true, ...session.agentSession }));
    const goal = { id: "goal-import", objective: "Finish the import review", status: "paused", timeUsedSeconds: 73056 };
    hintRealtime.state.goal = codexGoalView(goal);
    hintRealtime.state.updateGoal = (command: Record<string, unknown>) => {
      goal.status = command.action === "pause" ? "paused" : "active";
      return goal;
    };
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/agent-plan-usage`, route => fulfillJson(route, {
      ok: true, status: "available", windows: [{ windowDurationMins: 10080, remainingPercent: 73 }]
    }));
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
    const input = page.getByLabel("Message AI assistant");
    const settings = page.getByRole("button", { name: /^Chat mode/ });
    const notice = page.getByRole("status").filter({ hasText: "The assistant stopped because its progress could not be tracked." });
    for (const width of [390, 768, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(input).toBeVisible();
      await expect(notice).not.toBeVisible();
      const row = page.locator(".studio-autopilot__composer-actions:visible");
      await expect(row.getByRole("button", { name: "Goal paused", exact: true })).toBeVisible();
      await expect(row.getByRole("button", { name: "Weekly Codex allowance remaining: 73%", exact: true })).toBeVisible();
      const bounds = await row.locator("button:visible").evaluateAll(buttons => buttons.map(button => {
        const { y, height } = button.getBoundingClientRect();
        return y + height / 2;
      }));
      expect(Math.max(...bounds) - Math.min(...bounds)).toBeLessThan(2);
      expect(await row.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await page.screenshot({ path: test.info().outputPath(`composer-${width}.png`) });
    }
    await page.getByRole("button", { name: "Add to message", exact: true }).click();
    await expect(page.getByRole("button", { name: "Attach files", exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Attach files", exact: true })).toHaveCSS("justify-content", "flex-start");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Weekly Codex allowance remaining: 73%", exact: true }).click();
    await expect(page.getByText("Codex plan allowance", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await input.fill("Keep my draft");
    await settings.click();
    await expect(notice).toBeVisible();
    await expect(page.getByRole("button", { name: "Choose AI", exact: true })).not.toBeVisible();
    await expect(page.getByText("Chat mode", { exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(settings).toBeFocused();
    const starredRow = page.getByRole("button", { name: "Starred (0)", exact: true });
    await starredRow.click({ position: { x: 12, y: 16 } });
    await expect(page.getByLabel("Find a starred page or file", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Close starred", exact: true }).click();
    await expect(starredRow).toBeFocused();
    await settings.click();
    await page.screenshot({ path: test.info().outputPath("settings-menu.png") });
    // The one Continue above the message box carries on what waits first: the paused goal comes before the turn whose
    // progress was lost (assistantNextStep), so it resumes the goal and the draft stays.
    const continueButton = page.getByRole("button", { name: "Continue", exact: true });
    await continueButton.click();
    await expect.poll(() => hintRealtime.state.goalCommands).toEqual([expect.objectContaining({ action: "resume" })]);
    await expect(page.getByText("Chat mode", { exact: true })).not.toBeVisible();
    await expect(input).toHaveValue("Keep my draft");
    expect(messages).toHaveLength(0);
    // Then Continue carries on the lost turn: with a draft it only returns to it, and it sends "Continue." once the
    // message box is empty.
    // The step's own headline: a cut headline's tooltip, open while the pointer rests on it, holds the same words.
    await expect(page.getByTestId("vibe64-next-step").getByText("Vibe64 lost track of the assistant", { exact: true })).toBeVisible();
    await continueButton.click();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("Keep my draft");
    expect(messages).toHaveLength(0);
    await input.fill("");
    await continueButton.click();
    await expect.poll(() => messages.length).toBe(1);
    expect(messages[0].message).toBe("Continue.");
    expect(hintRealtime.state.goalCommands).toHaveLength(1);
    expect(errors).toEqual([]);
  });

  hintTest("@compact-composer keeps Send in one row with the goal and allowance controls in narrow panes", async ({ page, hintRealtime }, testInfo) => {
    await mockDirectChat(page);
    const session = { ...directSession(), assistantSelection: { engineId: "codex" } };
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}`, route => fulfillJson(route, { ok: true, ...session }));
    hintRealtime.state.goal = codexGoalView(null);
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/agent-plan-usage`, route => fulfillJson(route, {
      ok: true, status: "available", windows: [{ windowDurationMins: 10080, remainingPercent: 35 }]
    }));
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
    const row = page.locator(".studio-autopilot__composer-actions:visible");
    await expect(row.getByRole("button", { name: "Set goal", exact: true })).toBeVisible();
    await expect(row.getByRole("button", { name: "Weekly Codex allowance remaining: 35%", exact: true })).toBeVisible();
    for (const width of [390, 470, 768, 1280]) {
      await page.setViewportSize({ width, height: 844 });
      await page.getByLabel("Message AI assistant").fill("Review issue #35 and suggest the next steps.");
      const centers = await row.locator("button:visible").evaluateAll(buttons => buttons.map(button => {
        const box = button.getBoundingClientRect();
        return box.top + box.height / 2;
      }));
      expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(2);
      expect(await row.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await row.screenshot({ path: testInfo.outputPath(`composer-row-${width}.png`) });
    }
  });

  for (const viewport of [{ width: 390, phone: true }, { width: 1280, phone: false }]) {
    test.describe(`passes at ${viewport.width}px`, () => {
      test.use({ hasTouch: viewport.phone, isMobile: viewport.phone });
      for (const theme of ["light", "dark"] as const) {
        hintTest(`@passes suggests a pass, lists them with Genesis's runs and runs one as the person's message, in ${theme}`, async ({ page, hintRealtime }, testInfo) => {
          await page.setViewportSize({ width: viewport.width, height: 844 });
          await page.addInitScript((value) => window.localStorage.setItem("vibe64.appearance", JSON.stringify(value)), theme);
          await mockDirectChat(page);
          const day = 24 * 60 * 60 * 1000;
          const ago = (days: number) => new Date(Date.now() - days * day).toISOString();
          // Genesis's own list, with when each pass last completed and the commits since.
          const runs: Record<string, { lastRun: string | null, commitsSince: number }> = {
            deslop: { lastRun: ago(2), commitsSince: 6 },
            "ui-pass": { lastRun: ago(5), commitsSince: 11 },
            "identity-pass": { lastRun: ago(40), commitsSince: 64 },
            "quality-pass": { lastRun: ago(25), commitsSince: 42 },
            "data-pass": { lastRun: null, commitsSince: 12 },
            "security-pass": { lastRun: ago(3), commitsSince: 9 },
            "ux-pass": { lastRun: null, commitsSince: 12 },
            "speed-pass": { lastRun: null, commitsSince: 12 },
            review: { lastRun: null, commitsSince: 12 },
            "test-pass": { lastRun: null, commitsSince: 12 }
          };
          // A pass that completed also offers the changes since the commit that recorded it, as Genesis writes that run.
          const sinceLast = (title: string, commitsSince: number) => ({
            id: "since-last",
            label: `Since last completed (abc1234, ${commitsSince} ${commitsSince === 1 ? "commit" : "commits"})`,
            request: `${title}: the changes since commit abc1234, judged against the whole app.`
          });
          const passes = GENESIS_PASSES.map((pass) => ({
            ...pass,
            ...runs[pass.id],
            runs: runs[pass.id].lastRun ? [...pass.runs, sinceLast(pass.title, runs[pass.id].commitsSince)] : pass.runs,
            snoozedUntil: "",
            dismissed: false
          }));
          // The server's rule picks the quality pass, the one pass due: overdue, with enough commits.
          let recommendation = "quality-pass";
          let listing: Record<string, unknown> = { unavailable: null, passes };
          const changes: Record<string, unknown>[] = [];
          await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/passes`, (route) => fulfillJson(route, { ok: true, sessionId: SESSION_ID, ...listing, recommendation }));
          await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/passes/recommendation`, (route) => {
            changes.push(requestBodyWithoutOrigin(route.request()));
            recommendation = "";
            return fulfillJson(route, { ok: true, sessionId: SESSION_ID, ...listing, recommendation });
          });
          await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
          const suggestion = page.getByRole("status").filter({ hasText: "Your app has changed a lot since Quality pass was last completed. Run it again?" });
          await expect(suggestion).toContainText("42 commits in 25 days.");
          // One Run, since the pass last completed: no Whole app or Deep beside it.
          await expect(suggestion.getByRole("button")).toHaveText(["Run", "Later", "Dismiss"]);
          await expect(suggestion.getByRole("button", { name: "Run Quality pass", exact: true })).toBeEnabled();
          const row = page.locator(".studio-autopilot__composer-actions:visible");
          expect(await row.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
          await page.screenshot({ path: testInfo.outputPath(`passes-suggestion-${viewport.width}-${theme}.png`), animations: "disabled" });

          await page.getByRole("button", { name: "Passes", exact: true }).click();
          const list = page.getByRole("dialog", { name: "Passes" });
          // A tick per pass and no run on its line: Whole and Deep are gone, and Run is one button for those selected. The
          // Visual identity runs only when named, so it sits under One-off passes with its own Run and no tick (1dbcc6ba5).
          const regular = list.getByRole("list", { name: "Passes to run" });
          const oneOff = list.getByRole("list", { name: "One-off passes" });
          await expect(regular.getByRole("button", { name: /^Run /u })).toHaveCount(0);
          for (const pass of passes.filter(({ id }) => id !== "identity-pass")) {
            await expect(regular.getByRole("checkbox", { name: `Select ${pass.title}`, exact: true })).toBeEnabled();
          }
          await expect(oneOff.locator(".vibe64-passes__name")).toHaveText(["Visual identity"]);
          await expect(oneOff.getByRole("button", { name: /^Run /u })).toHaveCount(1);
          await expect(oneOff.getByRole("button", { name: "Run Visual identity", exact: true })).toBeEnabled();
          await expect(list.getByRole("checkbox", { name: "Select Visual identity", exact: true })).toHaveCount(0);
          await expect(list.getByText(/\bDeep\b|Run several/u)).toHaveCount(0);
          await expect(list).toContainText("Never completed");
          const date = await page.evaluate((iso) => new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" }).format(new Date(iso)),
            String(passes.find(({ id }) => id === "quality-pass")?.lastRun));
          await expect(list).toContainText(`Last: ${date} · 42 commits since`);
          await expect(list).toBeInViewport();
          await page.screenshot({ path: testInfo.outputPath(`passes-list-${viewport.width}-${theme}.png`), animations: "disabled" });
          if (viewport.phone) {
            const box = await list.boundingBox();
            expect(box && box.width <= viewport.width).toBe(true);
          }
          await page.getByRole("button", { name: "Close passes", exact: true }).click();
          await expect(list).toHaveCount(0);

          await suggestion.getByRole("button", { name: "Later", exact: true }).click();
          await expect(suggestion).toHaveCount(0);
          expect(changes).toEqual([{ passId: "quality-pass", action: "snooze" }]);
          expect(hintRealtime.state.messages).toHaveLength(0);

          await page.getByRole("button", { name: "Passes", exact: true }).click();
          // Select a pass as an email is selected, then Run: the dialog's default is since it last ran.
          await list.getByText("Quality pass", { exact: true }).click();
          const bar = list.locator(".vibe64-passes__bar");
          await expect(bar).toContainText("1 selected");
          await bar.getByRole("button", { name: "Run", exact: true }).click();
          const choose = page.getByRole("dialog", { name: "Run Quality pass" });
          await expect(choose.getByRole("radio", { name: /Since it last ran/u })).toBeChecked();
          await expect(choose.getByRole("radio", { name: /The full codebase/u })).not.toBeChecked();
          await page.screenshot({ path: testInfo.outputPath(`passes-run-${viewport.width}-${theme}.png`), animations: "disabled" });
          await choose.getByRole("button", { name: "Run", exact: true }).click();
          await expect.poll(() => hintRealtime.state.messages.length).toBe(1);
          const request = "Quality pass: the changes since commit abc1234, judged against the whole app.";
          expect(hintRealtime.state.messages[0]).toEqual(expect.objectContaining({ message: request, genesisTask: "quality-pass" }));
          await expect(list).toHaveCount(0);
          await expect(page.getByText(request, { exact: true })).toBeVisible();

          // A project pinned to a Genesis that runs no pass: the list says why and names the update, and offers no run.
          const reason = "This Genesis source (genesis-compiler 1.10.15) cannot run passes.";
          listing = { unavailable: reason, passes: passes.map((pass) => ({ ...pass, unavailable: reason, runs: [] })) };
          await page.getByRole("button", { name: "Passes", exact: true }).click();
          await expect(list.getByRole("alert")).toHaveText(reason);
          await expect(list).toContainText("Data pass");
          // No tick can be set, and the one-off line's Run stays, disabled (1dbcc6ba5); no other Run.
          await expect(regular.getByRole("checkbox", { name: "Select Data pass", exact: true })).toBeDisabled();
          await expect(list.getByRole("button", { name: /^Run /u })).toHaveCount(1);
          await expect(oneOff.getByRole("button", { name: "Run Visual identity", exact: true })).toBeDisabled();
          await page.screenshot({ path: testInfo.outputPath(`passes-unavailable-${viewport.width}-${theme}.png`), animations: "disabled" });
        });
      }
    });
  }

  hintTest("sends an ordinary chat message without orchestration metadata or a prompts section", async ({ page, hintRealtime }) => {
    // Main chat sends through its conversation owner.
    const messages = hintRealtime.state.messages;
    await mockDirectChat(page);

    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);

    await expect(page.getByText("Prompts", { exact: true })).toHaveCount(0);

    const composer = page.getByLabel("Message AI assistant");
    await composer.fill("Make the smallest safe change.");
    await page.getByRole("button", { name: "Send message" }).click();

    await expect.poll(() => messages).toHaveLength(1);
    expect(messages[0]).toEqual(expect.objectContaining({
      displayMessage: "Make the smallest safe change.",
      message: "Make the smallest safe change."
    }));
    expect(messages[0].messageId).toMatch(/^message_tab_/u);
    expect(messages[0]).not.toHaveProperty("actionId");
    expect(messages[0]).not.toHaveProperty("intentId");
    await expect(page.getByText("Make the smallest safe change.", { exact: true })).toBeVisible();
    await expect(composer).toHaveValue("");
  });

  hintTest("suggestions preserve composer height while authored input still grows it", async ({ page }) => {
    await page.setViewportSize({ height: 844, width: 390 });
    const longPrompt = "Show me the simplest useful first version";
    await mockDirectChat(page, { includeWorktreePaths: true });
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/agent-session`, (route) => fulfillJson(route, {
      ok: true, ...directSession().agentSession
    }));
    await routeApiEndpoint(page, "/vibe64/settings", async (route) => {
      await fulfillJson(route, {
        ok: true,
        promptHints: {
          canEdit: true,
          enabled: true
        }
      });
    });
    await routeApiEndpoint(
      page,
      `/vibe64/sessions/${SESSION_ID}/assistant-access`,
      async (route) => {
        await fulfillJson(route, {
          accessLabel: "Workspace use",
          available: true,
          canRequestMessage: false,
          canUse: true,
          ok: true,
          ownerOnly: false
        });
      }
    );
    await routeApiEndpoint(
      page,
      `/vibe64/sessions/${SESSION_ID}/prompt-hints`,
      async (route) => {
        await fulfillJson(route, {
          ok: true,
          status: "ready",
          suggestions: [
            { label: "Plan first version", prompt: longPrompt },
            { label: "Shape app idea", prompt: "Help me shape my app idea" },
            { label: "Decide first steps", prompt: "What should we decide first?" }
          ]
        });
      }
    );

    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
    await page.addStyleTag({
      content: ".assistant-prompt-input__input { width: 10rem !important; }"
    });

    const composer = page.getByLabel("Message AI assistant");
    const suggestion = page.getByRole("button", {
      name: `Use suggestion: ${longPrompt}`
    });
    await expect(suggestion).toBeVisible({ timeout: 15_000 });
    const composerHeight = () => composer.evaluate((element) => (
      element.getBoundingClientRect().height
    ));
    const initialHeight = await composerHeight();

    await suggestion.hover();
    await expect(composer).toHaveAttribute("placeholder", longPrompt);
    await expect.poll(composerHeight).toBe(initialHeight);

    await composer.hover();
    await expect(composer).not.toHaveAttribute("placeholder", longPrompt);
    await expect.poll(composerHeight).toBe(initialHeight);

    await suggestion.click();

    await expect(composer).toHaveValue(longPrompt);
    await expect.poll(composerHeight).toBe(initialHeight);
    const constrainedComposer = await composer.evaluate((element) => ({
      clientHeight: element.clientHeight,
      overflowY: window.getComputedStyle(element).overflowY,
      scrollHeight: element.scrollHeight
    }));
    expect(constrainedComposer.scrollHeight).toBeGreaterThan(constrainedComposer.clientHeight);
    expect(constrainedComposer.overflowY).toBe("auto");

    await composer.press("End");
    await composer.type(" Add the focused interaction test too.");

    await expect.poll(composerHeight).toBeGreaterThan(initialHeight);
  });

  {
    // The behaviour runs once, at 390px, where the chat is narrowest. Its point is the geometry at each width, so at
    // 960px (the one pane, wide) and 1600px (beside the project), in place, every state it reaches keeps that width's
    // own geometry as at 390px: the hint row's height and its place on the composer, and the conversation's box and
    // scroll position, the same as that width's own empty (or grown) composer.
    const width = 390;
    const otherWidths = [widthOf(960, 900), widthOf(1600, 900)];
    // The chat at 390px with five turns of history and hints that wait for the test: their policy until enableHints,
    // the suggestions until showSuggestions, which fail from failHints on.
    async function hintSpaceChat(page: Page, hintRealtime: HintRealtime) {
      await page.setViewportSize({ height: 900, width });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const agentTurn = { active: false, id: "", state: "idle" };
      await mockDirectChat(page, { agentTurn, includeWorktreePaths: true });
      // One history page (ten messages): a reader detached near its top would
      // otherwise load older messages, whose anchor settles the scroll
      // position on its own schedule.
      hintRealtime.state.conversationLog = Array.from({ length: 5 }, (_, index) => scrollTestTurn(index + 1));
      await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/agent-session`, (route) => fulfillJson(route, {
        ok: true, ...directSession({ agentTurn }).agentSession
      }));
      let enableHints!: () => void;
      const policyReady = new Promise<void>((resolve) => { enableHints = resolve; });
      await routeApiEndpoint(page, "/vibe64/settings", async (route) => {
        await policyReady;
        await fulfillJson(route, { ok: true, promptHints: { canEdit: true, enabled: true } });
      });
      // Hints for a conversation with history run on the prompt-hint role.
      await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/assistant-access`, (route) => fulfillJson(route, {
        ok: true, available: true, canUse: true, purposes: { prompt_hint: { available: true } }
      }));
      let showSuggestions!: () => void;
      const suggestionsReady = new Promise<void>((resolve) => { showSuggestions = resolve; });
      let failing = false;
      await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/prompt-hints`, async (route) => {
        await suggestionsReady;
        if (failing) {
          await route.fulfill({ status: 503, json: { error: "Suggestions unavailable" } });
          return;
        }
        await fulfillJson(route, { ok: true, status: "ready", suggestions: [
          { label: "Plan first version", prompt: "Help me plan the first version" },
          { label: "Explain project", prompt: "Explain the current project" },
          { label: "Decide next steps", prompt: "Help me decide the next steps" }
        ] });
      });
      // Hint requests are at least 30 s apart; a test moves the page's clock
      // past that wait instead of sleeping through it, once the page shows it
      // is waiting (--loading), so the wait exists before the clock moves. Its
      // live connection lets that clock run 90 s ahead (three such jumps): by
      // the moved clock alone its server's ping would be overdue, and the page
      // would drop the connection and show the row that says so above the
      // conversation while it reconnects, at whatever moment the drop came.
      hintRealtime.allowClockAhead(90_000);
      await page.clock.install();
      await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
      const hints = sessionChat(page).locator("[data-assistant-composer-support]");
      const composer = page.getByLabel("Message AI assistant");
      const geometry = () => page.locator(".studio-autopilot__chat-panel").evaluate((panel) => {
        const bounds = (selector: string) => {
          const rect = panel.querySelector(selector)!.getBoundingClientRect();
          return { top: rect.top, bottom: rect.bottom, height: rect.height };
        };
        return {
          hints: bounds("[data-assistant-composer-support]"),
          composer: bounds(".studio-autopilot__composer"),
          conversation: bounds(".assistant-transcript"),
          scrollTop: panel.querySelector(".assistant-transcript__body")!.scrollTop
        };
      });
      type Geometry = Awaited<ReturnType<typeof geometry>>;
      // A width the page was just moved to has its geometry once two reads in a row agree.
      const steadyGeometry = async () => {
        let previous = "";
        let current!: Geometry;
        await expect.poll(async () => {
          current = await geometry();
          const same = JSON.stringify(current) === previous;
          previous = JSON.stringify(current);
          return same;
        }).toBe(true);
        return current;
      };
      // The composer and the hint row, the controls this behaviour types into and moves through.
      const usableAt = async (other: Width) => {
        await expectUsable(page, `${CHAT_PANEL} .studio-autopilot__composer`, other.name);
        await expectUsable(page, `${CHAT_PANEL} [data-assistant-composer-support]`, other.name);
      };
      // The page's one live connection, the conversation at its end and then read a little above it, and the empty
      // composer's geometry here and at each other width, measured there.
      const emptyAtEachWidth = async () => {
        await expect(composer).toBeVisible();
        await expect(hints).toHaveClass(/--hidden/);
        // A lost connection shows its own row above the conversation, which moves it.
        await expect.poll(() => hintRealtime.state.connectionAttempts).toBe(1);
        const conversation = sessionChat(page).locator(".assistant-transcript__body");
        await expect.poll(() => conversationDistanceFromBottom(conversation)).toBeLessThanOrEqual(48);
        await detachConversation(conversation, 600, "touch");
        const empty = await geometry();
        expect(empty.hints.height).toBe(36);
        expect(empty.hints.bottom).toBe(empty.composer.top);
        const emptyAt: Record<string, Geometry> = {};
        await atOtherWidths(page, otherWidths, async (other) => {
          await expect(composer).toBeVisible();
          const measured = emptyAt[other.name] = await steadyGeometry();
          expect(measured.hints.height, other.name).toBe(36);
          expect(measured.hints.bottom, other.name).toBe(measured.composer.top);
          await usableAt(other);
        });
        return { empty, emptyAt };
      };
      // The page never lost its live connection, and never showed it as lost.
      const keptConnection = async () => {
        expect(hintRealtime.state.connectionAttempts, "the page never lost its live connection").toBe(1);
        await expect(page.locator("[data-vibe64-connection-recovery]")).toHaveCount(0);
      };
      return { errors, agentTurn, enableHints, showSuggestions, failHints: () => { failing = true; }, hints, composer, geometry,
        steadyGeometry, usableAt, emptyAtEachWidth, keptConnection };
    }
    hintTest("keeps hint space stable while the hint row loads, shows suggestions and hides them", async ({ page, hintRealtime }) => {
      const { errors, enableHints, showSuggestions, hints, geometry, usableAt, emptyAtEachWidth, keptConnection } =
        await hintSpaceChat(page, hintRealtime);
      type Geometry = Awaited<ReturnType<typeof geometry>>;
      const holdsAtOtherWidths = (expected: Record<string, Geometry>) => atOtherWidths(page, otherWidths, async (other) => {
        await expect.poll(geometry, { message: `the geometry at ${other.name}` }).toEqual(expected[other.name]);
      });
      const { empty, emptyAt } = await emptyAtEachWidth();

      enableHints();
      await expect(hints).toHaveClass(/--loading/);
      await expect.poll(geometry).toEqual(empty);
      await holdsAtOtherWidths(emptyAt);
      showSuggestions();
      await expect(hints).toHaveClass(/--ready/);
      await expect.poll(geometry).toEqual(empty);
      await atOtherWidths(page, otherWidths, async (other) => {
        await expect.poll(geometry, { message: `the geometry at ${other.name}` }).toEqual(emptyAt[other.name]);
        await usableAt(other);
      });
      const suggestion = hints.getByRole("button").first();
      await suggestion.focus();
      await expect.poll(geometry).toEqual(empty);
      await holdsAtOtherWidths(emptyAt);
      await suggestion.press("Escape");
      await expect(hints).toHaveClass(/--hidden/);
      await expect.poll(geometry).toEqual(empty);
      await holdsAtOtherWidths(emptyAt);
      await keptConnection();
      expect(errors).toEqual([]);
    });

    hintTest("follows the growing composer at each width", async ({ page, hintRealtime }, testInfo) => {
      const { errors, enableHints, showSuggestions, hints, composer, geometry, steadyGeometry, usableAt, emptyAtEachWidth,
        keptConnection } = await hintSpaceChat(page, hintRealtime);
      type Geometry = Awaited<ReturnType<typeof geometry>>;
      const { empty, emptyAt } = await emptyAtEachWidth();
      // Each other width's own grown geometry, measured there.
      const grownAt: Record<string, Geometry> = {};
      // The hint row's states before a draft, the first test checks at each width: here they lead to the draft.
      enableHints();
      await expect(hints).toHaveClass(/--loading/);
      showSuggestions();
      await expect(hints).toHaveClass(/--ready/);
      const suggestion = hints.getByRole("button").first();
      await suggestion.focus();
      await suggestion.press("Escape");
      await expect(hints).toHaveClass(/--hidden/);
      await composer.fill(Array.from({ length: 35 }, (_, index) => `Line ${index + 1}: keep this draft visible.`).join("\n"));
      await expect(hints).toHaveClass(/--loading/);
      await page.clock.fastForward(30_000);
      await expect(hints).toHaveClass(/--ready/);
      await expect.poll(async () => (await geometry()).composer.height).toBeGreaterThan(empty.composer.height);
      const grown = await geometry();
      expect(grown.composer.top).toBeLessThan(empty.composer.top);
      expect(grown.hints.height).toBe(empty.hints.height);
      expect(grown.hints.bottom).toBe(grown.composer.top);
      expect(grown.conversation.height).toBeLessThan(empty.conversation.height);
      expect(grown.scrollTop).toBe(empty.scrollTop);
      expect(await composer.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
      await atOtherWidths(page, otherWidths, async (other) => {
        const before = emptyAt[other.name];
        await expect.poll(async () => (await geometry()).composer.height, { message: `the composer at ${other.name}` })
          .toBeGreaterThan(before.composer.height);
        const measured = grownAt[other.name] = await steadyGeometry();
        expect(measured.composer.top, other.name).toBeLessThan(before.composer.top);
        expect(measured.hints.height, other.name).toBe(before.hints.height);
        expect(measured.hints.bottom, other.name).toBe(measured.composer.top);
        expect(measured.conversation.height, other.name).toBeLessThan(before.conversation.height);
        expect(measured.scrollTop, other.name).toBe(before.scrollTop);
        expect(await composer.evaluate((element) => element.scrollHeight > element.clientHeight), other.name).toBe(true);
        await usableAt(other);
      });
      await suggestion.focus();
      await suggestion.press("Escape");
      await expect(hints).toHaveClass(/--hidden/);
      await expect.poll(geometry).toEqual(grown);
      await page.screenshot({ path: testInfo.outputPath("growing-composer.png") });
      await atOtherWidths(page, otherWidths, async (other) => {
        await expect.poll(geometry, { message: `the geometry at ${other.name}` }).toEqual(grownAt[other.name]);
        await page.screenshot({ path: testInfo.outputPath(`growing-composer-${other.name}.png`) });
      });
      await keptConnection();
      expect(errors).toEqual([]);
    });

    hintTest("keeps hint space stable when hints fail and while the assistant works", async ({ page, hintRealtime }) => {
      const { errors, agentTurn, enableHints, showSuggestions, failHints, hints, composer, geometry, emptyAtEachWidth,
        keptConnection } = await hintSpaceChat(page, hintRealtime);
      type Geometry = Awaited<ReturnType<typeof geometry>>;
      const holdsAtOtherWidths = (expected: Record<string, Geometry>) => atOtherWidths(page, otherWidths, async (other) => {
        await expect.poll(geometry, { message: `the geometry at ${other.name}` }).toEqual(expected[other.name]);
      });
      const { empty, emptyAt } = await emptyAtEachWidth();
      // The hint row's states before a draft, the first test checks at each width: here they lead to the draft.
      enableHints();
      await expect(hints).toHaveClass(/--loading/);
      showSuggestions();
      await expect(hints).toHaveClass(/--ready/);
      const suggestion = hints.getByRole("button").first();
      await suggestion.focus();
      await suggestion.press("Escape");
      await expect(hints).toHaveClass(/--hidden/);
      await composer.fill(Array.from({ length: 35 }, (_, index) => `Line ${index + 1}: keep this draft visible.`).join("\n"));
      await expect(hints).toHaveClass(/--loading/);
      await page.clock.fastForward(30_000);
      await expect(hints).toHaveClass(/--ready/);
      await suggestion.focus();
      await suggestion.press("Escape");
      await expect(hints).toHaveClass(/--hidden/);

      failHints();
      await composer.fill("");
      await expect(hints).toHaveClass(/--loading/);
      await expect.poll(geometry).toEqual(empty);
      await holdsAtOtherWidths(emptyAt);
      await page.clock.fastForward(30_000);
      await expect(hints).toHaveClass(/--hidden/);
      await expect.poll(geometry).toEqual(empty);
      await holdsAtOtherWidths(emptyAt);
      // The conversation owner reports the turn starting and ending.
      Object.assign(agentTurn, { active: true, id: "hint-layout-turn", state: "inProgress" });
      hintRealtime.state.session.agentSession.turn = { ...agentTurn };
      hintRealtime.publishTurn();
      await expect(hints).toHaveClass(/--assistant/);
      await expect.poll(geometry).toEqual(empty);
      await holdsAtOtherWidths(emptyAt);
      Object.assign(agentTurn, { active: false, id: "", state: "idle" });
      hintRealtime.state.session.agentSession.turn = { ...agentTurn };
      hintRealtime.publishTurn();
      await expect(hints).toHaveClass(/--loading/);
      await page.clock.fastForward(30_000);
      await expect(hints).toHaveClass(/--hidden/);
      await expect.poll(geometry).toEqual(empty);
      await holdsAtOtherWidths(emptyAt);
      await keptConnection();
      expect(errors).toEqual([]);
    });

    hintTest("opens at each width with the conversation at its end and the hint row its height above the composer", async ({
      page, hintRealtime
    }) => {
      const { errors, enableHints, showSuggestions, failHints, composer, steadyGeometry, usableAt } = await hintSpaceChat(page, hintRealtime);
      enableHints();
      showSuggestions();
      failHints();
      const conversation = sessionChat(page).locator(".assistant-transcript__body");
      // Each other width's own first load: the conversation opens at its end, and the hint row its height above the
      // composer.
      for (const other of otherWidths) {
        await page.setViewportSize(other);
        await page.reload();
        await expect(composer).toBeVisible();
        await expect.poll(() => conversationDistanceFromBottom(conversation), { message: other.name }).toBeLessThanOrEqual(48);
        const opened = await steadyGeometry();
        expect(opened.hints.height, other.name).toBe(36);
        expect(opened.hints.bottom, other.name).toBe(opened.composer.top);
        await usableAt(other);
      }
      expect(errors).toEqual([]);
    });
  }

  test.describe("composer delivery on a phone", () => {
    test.use({
      hasTouch: true,
      viewport: { height: 844, width: 390 }
    });

    hintTest("keeps typing available until one explicit text-only Steer is accepted", async ({ page, hintRealtime }) => {
      // Main chat sends through its conversation owner, which also reports the turn.
      const messages = hintRealtime.state.messages;
      const agentTurn: Record<string, unknown> = hintRealtime.state.session.agentSession.turn;
      Object.assign(agentTurn, { active: false, id: "", state: "idle" });
      let acceptInitialDelivery!: () => void;
      const initialDelivery = new Promise<void>((resolve) => {
        acceptInitialDelivery = resolve;
      });
      hintRealtime.state.deliver = async (message) => {
        if (messages.length === 1) {
          Object.assign(agentTurn, {
            active: true,
            id: "",
            state: "starting"
          });
          await initialDelivery;
        }
        return { ok: true, delivered: true, messageId: message.messageId };
      };
      await mockDirectChat(page, { agentTurn });

      await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);

      const composer = page.getByLabel("Message AI assistant");
      await composer.fill("Start the careful implementation.");
      await page.getByRole("button", { name: "Send message" }).click();
      await expect.poll(() => messages).toHaveLength(1);

      // Main chat queues while it sends, so its button stays Send (disabled
      // while the draft is empty) and the status reports the delivery.
      await expect(composer).toBeEnabled();
      await expect(sessionChat(page).locator(".assistant-composer-support__assistant-status")).toHaveText(/^Sending to assistant/u);
      await composer.fill("Keep the completion-race test focused.");

      // The conversation owner reports the starting turn.
      hintRealtime.publishTurn();
      acceptInitialDelivery();
      await expect(page.getByRole("button", {
        name: "Waiting for the assistant to accept guidance"
      })).toBeDisabled();
      await expect(composer).toHaveValue("Keep the completion-race test focused.");

      Object.assign(agentTurn, {
        active: true,
        id: "turn-direct-chat-active",
        state: "active"
      });
      hintRealtime.publishTurn();
      const steer = page.getByRole("button", { name: "Steer assistant" });
      await expect(steer).toBeEnabled();
      // Steer and Stop keep 48 px touch targets inside the narrow phone pane.
      const stop = sessionChat(page).getByRole("button", { name: "Stop", exact: true });
      await expect(stop).toBeVisible();
      for (const control of [steer, stop]) {
        const bounds = await touchTarget(control);
        expect(bounds?.height).toBeGreaterThanOrEqual(48);
        expect(bounds?.width).toBeGreaterThanOrEqual(48);
      }
      expect(await page.evaluate(() => (
        document.documentElement.scrollWidth <= window.innerWidth
      ))).toBe(true);
      await steer.click();

      await expect.poll(() => messages).toHaveLength(2);
      expect(messages[1]).toEqual(expect.objectContaining({
        displayMessage: "Keep the completion-race test focused.",
        message: "Keep the completion-race test focused."
      }));
      expect(messages[1]).not.toHaveProperty("attachmentIds");
      await expect(composer).toHaveValue("");
    });
  });

  hintTest("saves through the native project operation without sending a chat message", async ({ page, hintRealtime }) => {
    const messages = hintRealtime.state.messages;
    const saves: Record<string, unknown>[] = [];
    await mockDirectChat(page, {
      onSave(body) {
        saves.push(body);
      }
    });

    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);

    const saveButton = sessionChat(page).getByRole("button", { name: "Review selected session changes", exact: true });
    await expect(saveButton).toBeVisible();
    await expect(page.locator(".studio-home-shell-save-work-host")).toHaveCount(0);
    await saveButton.click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("Save changes", { exact: true })).toBeVisible();
    await expect(dialog.getByText("example-target-app · main", { exact: true })).toBeVisible();
    await expect(dialog.getByText("What's included", { exact: true })).toHaveCount(0);
    await expect(dialog.getByText(/Database data and chat history are separate/iu)).toHaveCount(0);

    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).not.toBeVisible();
    expect(messages).toHaveLength(0);

    await saveButton.click();
    await expect(dialog.getByText("What's included", { exact: true })).toHaveCount(0);
    const confirmButton = dialog.getByRole("button", { name: "Save", exact: true });
    await confirmButton.click();

    await expect.poll(() => saves).toHaveLength(1);
    expect(saves[0]).toEqual({ destinationReview: { sessionId: SESSION_ID, mode: "managed_git", repository: "example-target-app", branch: "main" } });
    expect(messages).toHaveLength(0);
    await expect(dialog).not.toBeVisible();
  });

  for (const scenario of [
    { mode: "local_source", repository: "/workspace/example-target-app", branch: "main", requirePullRequest: false, width: 390 },
    { mode: "local_source", repository: "/workspace/example-target-app", branch: "feature/editor", requirePullRequest: false, width: 1280 },
    { mode: "managed_git", repository: "example-target-app", branch: "main", requirePullRequest: false, width: 768 },
    { mode: "github", repository: "example/project", branch: "main", requirePullRequest: false, width: 390 },
    { mode: "github", repository: "example/project", branch: "feature/a-long-branch-name-for-reviewing-session-changes", requirePullRequest: false, width: 1280 },
    { mode: "github", repository: "example/project", branch: "feature/review", requirePullRequest: true, width: 390 }
  ]) {
    test(`reviews the exact ${scenario.mode} destination with PR requirement ${scenario.requirePullRequest} at ${scenario.width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: scenario.width, height: 844 });
      const destinationReview = { sessionId: SESSION_ID, mode: scenario.mode, repository: scenario.repository, branch: scenario.branch };
      const saves: Record<string, unknown>[] = [];
      const messageRequestReads: string[] = [];
      page.on("request", request => { if (request.url().includes("/message-suggestions")) messageRequestReads.push(request.url()); });
      await mockDirectChat(page, { workState: { unsaved: true, destination: destinationReview, publicationRequiresPullRequest: scenario.requirePullRequest }, onSave: (body) => { saves.push(body); } });
      const project = { ...readyProjectSelectionPayload.currentProject, repositoryMode: scenario.mode,
        repository: { mode: scenario.mode, defaultBranch: "main", ...(scenario.mode === "github" ? { github: { fullName: scenario.repository } } : {}) } };
      await routeApiEndpoint(page, "/vibe64/projects", (route) => fulfillJson(route, {
        ...readyProjectSelectionPayload, currentProject: project, projects: [project]
      }));
      await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
      const save = page.getByRole("button", { name: "Review selected session changes", exact: true });
      await expect(save.locator(`path[d="${materialSymbols.save.replace(/^svg:/u, "")}"]`)).toBeVisible();
      await expect(save.locator(`path[d="${icons.commit}"]`)).toHaveCount(scenario.mode === "github" ? 1 : 0);
      await page.screenshot({ path: testInfo.outputPath(`save-icon-${scenario.mode}-${scenario.width}.png`), animations: "disabled" });
      await save.click();
      const review = page.getByRole("dialog");
      // The review says the destination as the session tab's info does: a local folder is the
      // project's own repository, and a branch other than main is marked.
      const target = `${scenario.mode === "local_source" ? "Project repository" : scenario.repository} · ${scenario.branch}`;
      await expect(review.getByText(scenario.branch === "main" ? target : `${target} (not main)`, { exact: true })).toBeVisible();
      await expect(review.getByText(/\/workspace\//u)).toHaveCount(0);
      await expect(review.getByText(/Save open file edits first/)).toBeVisible();
      for (const button of await review.getByRole("button").all()) {
        await expect.poll(async () => (await touchTarget(button)).height).toBeGreaterThanOrEqual(48);
      }
      const bounds = await review.locator(".v-card").boundingBox();
      expect(bounds!.width).toBeLessThanOrEqual(scenario.width);
      expect(bounds!.height).toBeLessThan(600);
      await page.screenshot({ path: testInfo.outputPath(`save-dialog-${scenario.mode}-${scenario.width}.png`), animations: "disabled" });
      if (scenario.mode === "local_source") {
        expect(messageRequestReads).toHaveLength(0);
        await expect(page.getByRole("region", { name: "Message requests", exact: true })).toHaveCount(0);
      }
      const publish = review.getByRole("button", { name: scenario.mode === "github"
        ? "Commit & push" : "Save", exact: true });
      await expect(publish).toHaveClass(scenario.requirePullRequest ? /v-btn--variant-outlined/ : /v-btn--variant-flat/);
      const createPr = review.getByRole("button", { name: "Create draft PR", exact: true });
      if (scenario.mode === "github") {
        await expect(createPr).toHaveClass(scenario.requirePullRequest ? /v-btn--variant-flat/ : /v-btn--variant-outlined/);
      } else {
        await expect(createPr).toHaveCount(0);
      }
      if (scenario.requirePullRequest) {
        await expect(publish).toBeDisabled();
        await review.getByRole("button", { name: "Create draft PR", exact: true }).click();
        const pullRequest = page.getByRole("dialog");
        await expect(pullRequest.getByRole("heading", { name: "Create pull request", exact: true })).toBeVisible();
        await expect(pullRequest.getByText(`${scenario.branch} → main`, { exact: true })).toBeVisible();
        await expect(pullRequest.getByText(/The base branch stays unchanged/)).toBeVisible();
        await expect(pullRequest.getByRole("checkbox", { name: "Create as draft" })).toBeChecked();
        await page.screenshot({ path: testInfo.outputPath(`pull-request-${scenario.width}.png`), animations: "disabled" });
        expect(saves).toHaveLength(0);
      } else {
        await publish.click();
        await expect.poll(() => saves).toEqual([{ destinationReview }]);
      }
    });
  }

  for (const viewport of [{ width: 390, phone: true }, { width: 1280, phone: false }]) {
    test.describe(`session info at ${viewport.width}px`, () => {
      test.use({ hasTouch: viewport.phone, isMobile: viewport.phone });
      for (const theme of ["light", "dark"] as const) {
        test(`names where each session saves, marking a branch other than main, in ${theme}`, async ({ page }, testInfo) => {
          await page.setViewportSize({ width: viewport.width, height: 844 });
          await page.addInitScript((value) => window.localStorage.setItem("vibe64.appearance", JSON.stringify(value)), theme);
          const branchSessionId = "save-target-branch-session";
          await mockDirectChat(page, {
            additionalSessionIds: [branchSessionId],
            sessionMetadata: { branch: `vibe64/${SESSION_ID}` },
            workState: { operation: null, unsaved: false, updateOperation: null }
          });
          const project = { ...readyProjectSelectionPayload.currentProject, repositoryMode: "github",
            repository: { mode: "github", defaultBranch: "main", github: { fullName: "example-owner/example-app" } } };
          await routeApiEndpoint(page, "/vibe64/projects", (route) => fulfillJson(route, {
            ...readyProjectSelectionPayload, currentProject: project, projects: [project]
          }));
          for (const [sessionId, branch] of [[SESSION_ID, "main"], [branchSessionId, "example-feature"]]) {
            await routeApiEndpoint(page, `/vibe64/sessions/${sessionId}/work`, (route) => fulfillJson(route, {
              destination: { sessionId, mode: "github", repository: "example-owner/example-app", branch },
              ok: true, operation: null, unsaved: false, updateOperation: null
            }));
          }
          await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
          // A marked branch's chip is filled with the theme's warning colour and its on-colour.
          const warning = theme === "dark"
            ? { background: "rgb(255, 183, 131)", color: "rgb(79, 37, 0)" }
            : { background: "rgb(148, 75, 0)", color: "rgb(255, 255, 255)" };
          for (const { sessionId, label, text, offMain } of [
            { sessionId: SESSION_ID, label: "Direct chat", text: "example-owner/example-app · main", offMain: false },
            { sessionId: branchSessionId, label: "Second session", text: "example-owner/example-app · example-feature (not main)", offMain: true }
          ]) {
            const tab = page.locator(`[data-vibe64-session-id="${sessionId}"]:visible`).first();
            await expect(tab).toBeVisible();
            const infoButton = tab.getByRole("button", { name: `Session info: ${label}. All work is saved`, exact: true });
            if (viewport.phone) await infoButton.click();
            else await tab.hover();
            const info = page.locator(".studio-ai-sessions__info:visible").filter({ hasText: label });
            await expect(info).toBeVisible();
            const savesTo = info.locator("dt", { hasText: "Saves to" });
            await expect(savesTo).toBeVisible();
            await expect(info.locator(".vibe64-save-target")).toHaveText(text);
            // The session's own working branch is a separate row (the fixture gives only the first session one).
            if (!offMain) {
              await expect(info.locator("dt", { hasText: "Session branch" })).toBeVisible();
              await expect(info).toContainText(`vibe64/${SESSION_ID}`);
            }
            const chip = info.locator(".vibe64-save-target__branch");
            if (offMain) {
              await expect(chip).toHaveCSS("background-color", warning.background);
              await expect(chip).toHaveCSS("color", warning.color);
            } else {
              await expect(info.locator(".vibe64-save-target--off-main")).toHaveCount(0);
            }
            const box = await info.boundingBox();
            expect(box!.x).toBeGreaterThanOrEqual(0);
            expect(box!.x + box!.width).toBeLessThanOrEqual(viewport.width);
            await page.screenshot({
              path: testInfo.outputPath(`save-target-${viewport.width}-${theme}-${offMain ? "branch" : "main"}.png`),
              animations: "disabled"
            });
            if (viewport.phone) await infoButton.click();
            else await page.mouse.move(0, 843);
            await expect(info).toHaveCount(0);
          }
        });
      }
    });
  }

  // A touch laptop's Chrome reports (hover: none) and (pointer: coarse), as a phone's does; a mouse reports neither.
  // Every tab shows its work state on all three, and that icon is the button that opens the tab's info.
  for (const device of [
    { name: "touch laptop", width: 1280, hasTouch: true, isMobile: false },
    { name: "phone", width: 390, hasTouch: true, isMobile: true },
    { name: "mouse", width: 1280, hasTouch: false, isMobile: false }
  ]) {
    test.describe(`session tab work state on a ${device.name}`, () => {
      test.use({ hasTouch: device.hasTouch, isMobile: device.isMobile });
      test("shows each tab's work-state icon, which opens its info by tap, click or keyboard without selecting or archiving", async ({ page }, testInfo) => {
        await page.setViewportSize({ width: device.width, height: 844 });
        const secondSessionId = "work-state-second-session";
        await mockDirectChat(page, {
          additionalSessionIds: [secondSessionId],
          workState: { operation: null, unsaved: false, updateOperation: null }
        });
        await routeApiEndpoint(page, `/vibe64/sessions/${secondSessionId}/work`, (route) => fulfillJson(route, {
          changedPaths: ["index.html", "src/app.js"], ok: true, operation: null, unsaved: true, updateOperation: null
        }));
        // The page publishes each selection; the second session must never be one.
        const selections: string[] = [];
        page.on("request", (request) => {
          if (request.method() === "PUT" && new URL(request.url()).pathname.endsWith("/sessions/current")) {
            selections.push(String(request.postDataJSON()?.sessionId || ""));
          }
        });
        await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}?session=${SESSION_ID}`);
        expect(await page.evaluate(() => matchMedia("(hover: none), (pointer: coarse)").matches)).toBe(device.hasTouch);
        const selectedTab = page.locator(`[data-vibe64-session-id="${SESSION_ID}"]:visible`).first();
        const otherTab = page.locator(`[data-vibe64-session-id="${secondSessionId}"]:visible`).first();
        await expect(selectedTab).toHaveAttribute("aria-label", "Direct chat. All work is saved.");
        await expect(otherTab).toHaveAttribute("aria-label", "Second session. 2 changes.");
        await expect(selectedTab).toHaveClass(/studio-ai-sessions__tab--active/u);
        // Each tab's width and its state icon's box, which this change keeps as a mouse showed them before.
        const layout = await page.locator(".studio-ai-sessions__tab:visible").evaluateAll((tabs) => tabs.map((tab) => {
          const icon = tab.querySelector(".studio-ai-sessions__repository-state")?.getBoundingClientRect();
          return { tab: tab.getAttribute("aria-label"), width: tab.getBoundingClientRect().width, icon: icon ? [icon.width, icon.height] : null };
        }));
        console.log(`session tabs on a ${device.name}: ${JSON.stringify(layout)}`);
        const press = (control: Locator) => device.hasTouch ? control.tap() : control.click();
        const infoFor = (label: string) => page.locator(".studio-ai-sessions__info:visible").filter({ hasText: label });

        for (const { tab, label, state, work } of [
          { tab: selectedTab, label: "Direct chat", state: "saved", work: "All work is saved" },
          { tab: otherTab, label: "Second session", state: "unsaved", work: "2 changes" }
        ]) {
          const stateButton = tab.getByRole("button", { name: `Session info: ${label}. ${work}`, exact: true });
          await expect(stateButton).toBeVisible();
          await expect(stateButton).toHaveClass(new RegExp(`studio-ai-sessions__repository-state--${state}`, "u"));
          await expect(stateButton).toHaveAttribute("title", work);
          await expect(stateButton).toHaveAttribute("aria-expanded", "false");
          // The icon is the tab's one info control: no separate info button.
          await expect(tab.getByRole("button", { name: /^Session info:/u })).toHaveCount(1);
          // The button is as large as its icon, so the tab keeps the width it had while the icon was not a button.
          const [buttonBox, iconBox] = await Promise.all([stateButton.boundingBox(), stateButton.locator(".v-icon").boundingBox()]);
          expect([buttonBox!.width, buttonBox!.height]).toEqual([iconBox!.width, iconBox!.height]);
          if (state === "saved") {
            // The selected tab's Archive follows the icon, and its touch target never covers it.
            const box = (await stateButton.boundingBox())!;
            for (const x of [box.x + 1, box.x + box.width / 2, box.x + box.width - 1]) {
              const hit = await page.evaluate(([pointX, pointY]) => document.elementFromPoint(pointX, pointY)?.closest("button")?.getAttribute("aria-label") || "", [x, box.y + box.height / 2]);
              expect(hit).toBe(`Session info: ${label}. ${work}`);
            }
          }
          await press(stateButton);
          const info = infoFor(label);
          await expect(info).toBeVisible();
          await expect(info.locator("dd", { hasText: work })).toBeVisible();
          await expect(stateButton).toHaveAttribute("aria-expanded", "true");
          await expect(page.getByRole("dialog").filter({ hasText: "Archive session?" })).toHaveCount(0);
          await page.screenshot({ path: testInfo.outputPath(`work-state-${device.name.replace(" ", "-")}-${state}.png`), animations: "disabled" });
          await press(stateButton);
          await expect(info).toHaveCount(0);
          await expect(stateButton).toHaveAttribute("aria-expanded", "false");

          // Enter and Space reach the icon, not the tab, which would select its session instead.
          await stateButton.focus();
          await page.keyboard.press("Enter");
          await expect(info).toBeVisible();
          await page.keyboard.press("Space");
          await expect(info).toHaveCount(0);
        }
        await expect(selectedTab).toHaveClass(/studio-ai-sessions__tab--active/u);
        await expect(otherTab).not.toHaveClass(/studio-ai-sessions__tab--active/u);
        expect(selections).not.toContain(secondSessionId);
      });

      // A short name puts the tab's centre near its work-state icon: a click or tap on the tab, or on the centre of its
      // name, selects the session, and only the icon's own box and the side away from the name open its info.
      test("a click or tap on a short tab, or on the centre of its name, selects its session without opening its info", async ({ page }) => {
        await page.setViewportSize({ width: device.width, height: 844 });
        const [betaId, gammaId] = ["work-state-beta-session", "work-state-gamma-session"];
        await mockDirectChat(page, {
          additionalSessionIds: [betaId, gammaId],
          additionalSessionNames: ["Beta", "Gamma"],
          workState: { operation: null, unsaved: false, updateOperation: null }
        });
        const selections: string[] = [];
        page.on("request", (request) => {
          if (request.method() === "PUT" && new URL(request.url()).pathname.endsWith("/sessions/current")) {
            selections.push(String(request.postDataJSON()?.sessionId || ""));
          }
        });
        await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}?session=${SESSION_ID}`);
        const tabFor = (sessionId: string) => page.locator(`[data-vibe64-session-id="${sessionId}"]:visible`).first();
        const underPoint = (x: number, y: number) => page.evaluate(([pointX, pointY]) => {
          const element = document.elementFromPoint(pointX, pointY);
          return element?.closest(".studio-ai-sessions__repository-state") ? "work-state icon"
            : element?.closest("[data-vibe64-session-id]")?.getAttribute("data-vibe64-session-id") || "";
        }, [x, y]);
        const press = (x: number, y: number) => device.hasTouch ? page.touchscreen.tap(x, y) : page.mouse.click(x, y);
        for (const [sessionId, name, point] of [[betaId, "Beta", "tab"], [gammaId, "Gamma", "name"]] as const) {
          const tab = tabFor(sessionId);
          await expect(tab.locator(".studio-ai-sessions__tab-label")).toHaveText(name);
          await expect(tab).not.toHaveClass(/studio-ai-sessions__tab--active/u);
          const box = (await (point === "tab" ? tab : tab.locator(".studio-ai-sessions__tab-label")).boundingBox())!;
          const [x, y] = [box.x + box.width / 2, box.y + box.height / 2];
          expect(await underPoint(x, y), `the centre of ${name}'s ${point}`).toBe(sessionId);
          await press(x, y);
          await expect(tab).toHaveClass(/studio-ai-sessions__tab--active/u);
          await expect.poll(() => selections).toContain(sessionId);
          await expect(page.locator(".studio-ai-sessions__info:visible")).toHaveCount(0);
        }
      });
    });
  }

  test("the selected tab's Archive answers Enter and Space, which reach it rather than the tab", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 844 });
    await mockDirectChat(page, { workState: { operation: null, unsaved: false, updateOperation: null } });
    const tab = page.locator(`[data-vibe64-session-id="${SESSION_ID}"]:visible`).first();
    const archive = tab.getByRole("button", { name: "Archive session", exact: true });
    const dialog = page.getByRole("dialog").filter({ hasText: "Archive session?" });
    // A fresh page for each key: the dialog stays open until it is answered.
    for (const key of ["Enter", "Space"]) {
      await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}?session=${SESSION_ID}`);
      await expect(tab).toHaveAttribute("aria-label", "Direct chat. All work is saved.");
      await archive.focus();
      await page.keyboard.press(key);
      await expect(dialog).toBeVisible();
    }
  });

  for (const width of [390, 1280]) {
    test(`offers Create PR after GitHub requires a pull request at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 844 });
      const destination = { sessionId: SESSION_ID, mode: "github", repository: "example/project", branch: "main" };
      await mockDirectChat(page, { workState: { destination, unsaved: true } });
      const project = { ...readyProjectSelectionPayload.currentProject, repositoryMode: "github",
        repository: { mode: "github", defaultBranch: "main", github: { fullName: "example/project" } } };
      await routeApiEndpoint(page, "/vibe64/projects", route => fulfillJson(route, {
        ...readyProjectSelectionPayload, currentProject: project, projects: [project]
      }));
      await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/save`, route => route.fulfill({
        status: 400, contentType: "application/json", body: JSON.stringify({ ok: false,
          code: "vibe64_pull_request_required", error: "GitHub requires a pull request to update main. Your work remains in this session." })
      }));
      await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
      await page.getByRole("button", { name: "Review selected session changes", exact: true }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Commit & push", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "Save changes", exact: true })).not.toBeVisible();
      const recovery = page.getByRole("region", { name: "Save work", exact: true }).getByRole("button", { name: "Create draft PR", exact: true });
      await expect(recovery).toBeVisible();
      await expect(page.getByText("GitHub requires a pull request to update main. Your work remains in this session.", { exact: true }).first()).toBeVisible();
      await recovery.click();
      await expect(page.getByRole("dialog").getByRole("heading", { name: "Create pull request", exact: true })).toBeVisible();
    });
  }

  test("opens the Changes panel from review without publishing", async ({ page }) => {
    const saves: unknown[] = [];
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await mockDirectChat(page, { onSave: body => { saves.push(body); } });
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
    await page.getByRole("button", { name: "Review selected session changes", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "View diff", exact: true }).click();
    await expect(page).toHaveURL(`${BASE_URL}${DASHBOARD_PATH}/changes`);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(errors).toEqual([]);
    expect(saves).toHaveLength(0);
  });

  for (const width of [390, 1280]) {
    test(`loads branches only on request and keeps branch confirmation reachable at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 577 });
      let branchReads = 0;
      const submissions: Record<string, unknown>[] = [];
      await mockDirectChat(page);
      const project = { ...readyProjectSelectionPayload.currentProject,
        repositoryMode: "managed_git", repository: { mode: "managed_git", defaultBranch: "main" } };
      await routeApiEndpoint(page, "/vibe64/projects", route => fulfillJson(route, {
        ...readyProjectSelectionPayload, currentProject: project, projects: [project]
      }));
      await routeApiEndpoint(page, "/vibe64/assistants/capabilities", route => fulfillJson(route, ASSISTANT_CATALOG));
      await routeApiEndpoint(page, "/vibe64/repository/branches", route => {
        branchReads += 1;
        return fulfillJson(route, { ok: true, defaultBranch: "main", branches: [{ name: "main", commit: "a".repeat(40) }] });
      });
      await routeApiEndpoint(page, "/vibe64/sessions", route => {
        if (route.request().method() === "POST") {
          submissions.push(requestBodyWithoutOrigin(route.request()));
          return fulfillJson(route, { ok: true, ...directSession() });
        }
        return fulfillJson(route, { ok: true, sessions: [directSession()],
          creation: { canCreate: true, showCreateAction: true, mode: "direct" }, limits: { openSessionCount: 1 } });
      });
      await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
      await page.getByRole("button", { name: "New session", exact: true }).click();
      let dialog = page.getByRole("dialog");
      await expect(dialog.getByRole("button", { name: "Create session", exact: true })).toBeEnabled();
      expect(branchReads).toBe(0);
      const workOn = async (choice: string) => {
        await dialog.locator(".v-select").filter({ has: page.getByRole("combobox", { name: "Work on", exact: true }) }).click();
        await openMenu(page).getByRole("option", { name: choice, exact: true }).click();
      };
      await workOn("Use an existing branch");
      await expect(dialog).toContainText(/Opens a new session on this branch\. Your changes will be saved to \S+:main\./);
      expect(branchReads).toBe(1);
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await page.getByRole("button", { name: "New session", exact: true }).click();
      dialog = page.getByRole("dialog");
      await expect(dialog.getByText("Project branch (main)", { exact: true })).toBeVisible();
      await workOn("Create a new branch");
      await dialog.getByRole("textbox", { name: "New branch name", exact: true }).fill("feature/review");
      await expect(dialog).toContainText(/Creates the branch and opens a new session\. Your changes will be saved to \S+:feature\/review\./);
      const submit = dialog.getByRole("button", { name: "Create branch & session", exact: true });
      await expect(submit).toBeEnabled();
      const bounds = await submit.boundingBox();
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(577);
      await submit.click();
      await expect.poll(() => submissions.length).toBe(1);
      expect(submissions[0].repositoryBranch).toEqual({ name: "feature/review", fromBranch: "main", expectedCommit: "a".repeat(40) });
      expect(submissions[0].assistantSelection).toEqual({});
    });
  }

  test("opens a pull request session on the main AI", async ({ page }) => {
    await mockDirectChat(page);
    const submissions: Record<string, unknown>[] = [];
    const project = { ...readyProjectSelectionPayload.currentProject,
      repositoryMode: "github", repository: { mode: "github", defaultBranch: "main" },
      githubRepository: { fullName: "example/project" } };
    await routeApiEndpoint(page, "/vibe64/projects", route => fulfillJson(route, {
      ...readyProjectSelectionPayload, currentProject: project, projects: [project]
    }));
    await routeApiEndpoint(page, "/vibe64/pull-requests/7", route => fulfillJson(route, {
      ok: true, pullRequest: { number: 7, title: "Review this branch", state: "OPEN", body: "An innocuous change.",
        headRefName: "feature/review", baseRefName: "main", headRepository: { nameWithOwner: "example/project" } }
    }));
    await routeApiEndpoint(page, "/vibe64/sessions", route => {
      if (route.request().method() === "POST") {
        const body = requestBodyWithoutOrigin(route.request());
        submissions.push(body);
        // The first answer is held, as a creation still preparing its source answers after two seconds; the page
        // repeats the same request until the session.
        return fulfillJson(route, submissions.length === 1
          ? { ok: true, creating: true, requestId: body.requestId, waitingFor: "source" }
          : { ok: true, ...directSession() });
      }
      return fulfillJson(route, { ok: true, sessions: [directSession()],
        creation: { canCreate: true, showCreateAction: true, mode: "direct" }, limits: { openSessionCount: 1 } });
    });
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/pull-requests?pr=7`);
    await page.getByRole("button", { name: "Open as session", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("checkbox", { name: "Choose a branch (advanced)" })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Create session", exact: true }).click();
    await expect.poll(() => submissions.length).toBe(2);
    expect(submissions[0]).toEqual({ assistantSelection: {}, pullRequestNumber: 7,
      requestId: expect.stringMatching(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u) });
    expect(submissions[1], "the repeat names the same creation").toEqual({ ...submissions[0], repeat: true });
  });

  hintTest("waits for assistant activity to settle before reviewing changes", async ({ page }) => {
    await mockDirectChat(page);
    let releasePreparation = () => {};
    const preparing = new Promise<void>((resolve) => { releasePreparation = resolve; });
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/agent-session`, async (route) => {
      await preparing;
      await fulfillJson(route, { ok: true });
    });
    try {
      await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
      const save = page.getByRole("button", { name: "Review selected session changes", exact: true });
      await expect(sessionChat(page).locator(".assistant-composer-support__assistant-status")).toHaveText("Loading assistant…");
      await expect(save).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Check for updates", exact: true })).toBeVisible();
      releasePreparation();
      await expect(save).toBeEnabled();
      await save.click();
      await expect(page.getByRole("dialog")).toBeVisible();
    } finally {
      releasePreparation();
    }
  });

  for (const width of [390, 821, 1280]) {
    for (const update of [false, true]) {
      test(`recovers an early ${update ? "Update" : "Save"} rejection at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await mockDirectChat(page, { workState: { unsaved: true, updateAvailable: update } });
        const error = "The assistant is still reconnecting. Wait until it is ready, then try again.";
        let attempts = 0;
        await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/${update ? "updates/apply" : "save"}`, async (route) => {
          attempts += 1;
          await route.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({ ok: false, code: "vibe64_agent_write_mode_busy", error, retryable: true })
          });
        });
        await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
        const header = page.getByRole("button", {
          name: update ? "Update session from main" : "Review selected session changes", exact: true
        });
        const confirm = async () => {
          if (!update) await page.getByRole("dialog").getByRole("button", { name: "Save", exact: true }).click();
        };
        await header.click();
        await confirm();
        const summary = page.locator(".vibe64-temporary-action-terminal").filter({ hasText: error });
        await expect(summary).toBeVisible();
        await expect(summary.locator(".vibe64-temporary-action-terminal__status")).toHaveCount(0);
        for (const paneWidth of [240, 360, 600]) {
          await summary.evaluate((element, size) => { element.style.width = `${size}px`; }, paneWidth);
          const bounds = await summary.boundingBox();
          // Error details, Fix it with AI, Retry, details and Dismiss.
          const buttons = await summary.getByRole("button").all();
          expect(buttons).toHaveLength(5);
          const buttonBounds = [];
          for (const button of buttons) {
            const box = (await button.boundingBox())!;
            expect(box.width).toBeGreaterThanOrEqual(40);
            expect(box.x).toBeGreaterThanOrEqual(bounds!.x);
            expect(box.x + box.width).toBeLessThanOrEqual(bounds!.x + bounds!.width);
            for (const previous of buttonBounds) {
              expect(box.x >= previous.x + previous.width || box.y >= previous.y + previous.height).toBe(true);
            }
            buttonBounds.push(box);
          }
          expect(await summary.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
        }
        await summary.evaluate((element) => { element.style.width = ""; });
        const title = update ? "Update session from main" : "Save work";
        await summary.getByRole("button", { name: `Show ${title} details`, exact: true }).click();
        await page.getByRole("button", { name: "Collapse", exact: true }).click();
        await summary.getByRole("button", { name: "Retry", exact: true }).click();
        await confirm();
        await expect.poll(() => attempts).toBe(2);
        await expect(summary).toBeVisible();
        await summary.getByRole("button", { name: "Dismiss", exact: true }).press("Enter");
        await expect(summary).not.toBeVisible();
        await header.click();
        await confirm();
        await expect.poll(() => attempts).toBe(3);
        await expect(summary).toBeVisible();
      });
    }
  }

  test("Save while the agent is active asks first, then saves its unfinished changes", async ({ page }) => {
    const saves: Record<string, unknown>[] = [];
    await mockDirectChat(page, {
      agentActive: true,
      onSave: body => { saves.push(body); }
    });

    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);

    await page.getByRole("button", { name: "Review selected session changes", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByText("The AI is still working. Save now, including its unfinished changes?", { exact: true })).toBeVisible();
    expect(saves).toHaveLength(0);
    await dialog.getByRole("button", { name: "Save now", exact: true }).click();
    await expect.poll(() => saves.length).toBe(1);
  });

  test.describe("session-chat Save on a phone", () => {
    test.use({
      hasTouch: true,
      viewport: { height: 844, width: 390 }
    });

    test("keeps one icon-only selected-session action in the chat header", async ({ page }) => {
      await mockDirectChat(page);
      await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);

      const sessionHeader = sessionChat(page).locator(".studio-autopilot__session-header");
      const saveButton = sessionHeader.getByRole("button", { name: "Review selected session changes", exact: true });
      await expect(saveButton).toBeVisible();
      await expect(saveButton).toHaveText("");
      // Session header actions are JSKIT's icon buttons, with 48 px touch targets.
      const bounds = await touchTarget(saveButton);
      expect(bounds.height).toBeGreaterThanOrEqual(48);
      expect(bounds.width).toBeGreaterThanOrEqual(48);
      expect(await page.evaluate(() => (
        document.documentElement.scrollWidth <= window.innerWidth
      ))).toBe(true);
      await expect(page.locator(".studio-home-shell-save-work-host")).toHaveCount(0);
    });
  });

  for (const width of [960, 1600]) {
    test(`keeps icon-only Save inside the session strip at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ height: 900, width });
      await mockDirectChat(page);
      await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);

      const saveButton = sessionChat(page).getByRole("button", {
        name: "Review selected session changes",
        exact: true
      });
      await expect(saveButton).toBeVisible();
      await expect(saveButton).toHaveText("");
      expect(await page.evaluate(() => (
        document.documentElement.scrollWidth <= window.innerWidth
      ))).toBe(true);
    });
  }

  test("keeps exactly one selected-session Save through switching and warm navigation", async ({ page }) => {
    const saves: string[] = [];
    await mockDirectChat(page, {
      additionalSessionIds: ["direct-chat-session-b"],
      onSave(_body, sessionId) {
        saves.push(sessionId);
      }
    });
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);

    const visibleChat = page.locator(".studio-autopilot__chat-panel:visible");
    const saveButton = visibleChat.getByRole("button", { name: "Review selected session changes" });
    await expect(saveButton).toHaveCount(1);
    await visibleChat.locator('[aria-label^="Direct chat."]').click();
    await expect(saveButton).toHaveCount(1);
    await visibleChat.locator('[aria-label^="Second session."]').click();
    await expect(saveButton).toHaveCount(1);

    await saveButton.click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(() => saves).toEqual(["direct-chat-session-b"]);

    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
    await expect(saveButton).toHaveCount(1);
    await page.goBack();
    await expect(page).toHaveURL(`${BASE_URL}${DASHBOARD_PATH}/env`);
    await expect(saveButton).toHaveCount(1);
    await page.goForward();
    await expect(page).toHaveURL(`${BASE_URL}${DEVELOPMENT_PATH}`);
    await expect(saveButton).toHaveCount(1);
  });

  test.describe("temporary AI mobile navigation", () => {
    test.use({
      hasTouch: true,
      viewport: { height: 844, width: 390 }
    });

    temporaryTest("switches between Main chat and temporary AI without stopping hidden work", async ({ page, hintRealtime }) => {
      const captured = hintRealtime.temporary!.captured;
      const messages = hintRealtime.state.messages;
      // Temporary 1's message stays in flight until Main chat is shown.
      const hiddenWork = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      try {
        await mockDirectChat(page, { temporaryOwner: true });
        await page.route("**/api/assistant/**", async (route) => {
          const { pathname } = new URL(route.request().url());
          if (route.request().method() !== "POST" || !pathname.endsWith("/messages") ||
              !decodeURIComponent(pathname).includes("vibe64-temporary:")) return route.fallback();
          held.resolve();
          await hiddenWork.promise;
          await route.fallback();
        });

        // Custom choices come from the same catalogue as the conversation owner's.
        const catalog = { ok: true, engines: [{ ...ASSISTANT_CATALOG.engines[0], revision: `sha256:${"b".repeat(64)}`,
          defaults: { agentId: "codex", modelProviderId: "openai", modelId: "main-model", variantId: "high" },
          modelProviders: [{ id: "openai", label: "OpenAI", connected: true, connectionStatus: "connected",
            models: [{ id: "main-model", label: "Main model", status: "available", variants: [{ id: "high", label: "High" }] }] }] }] };
        const session = { ...directSession(), assistantSelection: {
          ...catalog.engines[0].defaults, engineId: "codex", catalogRevision: catalog.engines[0].revision
        } };
        await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}`, route => fulfillJson(route, { ok: true, ...session }));
        await routeApiEndpoint(page, "/vibe64/assistants/capabilities", route => fulfillJson(route, catalog));
        await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
        await openTemporaryAiWorkspace(page);

        const workspace = page.getByRole("region", { name: "Temporary AI workspace" });
        const navigation = workspace.getByRole("navigation", {
          name: "Main and temporary conversations"
        });
        const input = workspace.getByLabel("Message temporary AI");
        await expect(workspace).toBeVisible();
        await expect(navigation.getByRole("button", { name: "Main chat", exact: true })).toBeVisible();
        await input.fill("Inspect this without changing it.");
        await workspace.getByRole("button", { name: /^Chat mode/ }).click();
        await page.getByRole("button", { name: /^Custom/ }).click();
        const custom = page.getByRole("dialog", { name: "Custom AI", exact: true });
        await custom.getByRole("combobox", { name: "Model", exact: true }).click();
        await openMenu(page).getByRole("option", { name: /Main model/ }).click();
        await custom.getByRole("button", { name: "Apply", exact: true }).click();
        await expect(custom).not.toBeVisible();
        await expect(input).toHaveValue("Inspect this without changing it.");
        await workspace.getByRole("button", { name: "Send message", exact: true }).click();
        await held.promise;

        await navigation.getByRole("button", { name: "New temporary AI task", exact: true }).click();
        await expect(navigation.getByRole("button", { name: "Temporary 2", exact: true })).toHaveAttribute(
          "aria-current",
          "page"
        );

        const coarseControls = [
          navigation.getByRole("button", { name: "Main chat", exact: true }),
          navigation.locator('[data-temporary-ai-task-id]').filter({ hasText: "Temporary 1" }),
          navigation.locator('[data-temporary-ai-task-id]').filter({ hasText: "Temporary 2" }),
          navigation.getByRole("button", { name: "Close Temporary 1", exact: true }),
          navigation.getByRole("button", { name: "Close Temporary 2", exact: true }),
          navigation.getByRole("button", { name: "New temporary AI task", exact: true }),
        ];
        for (const control of coarseControls) {
          const bounds = await touchTarget(control);
          expect(bounds?.height).toBeGreaterThanOrEqual(48);
          expect(bounds?.width).toBeGreaterThanOrEqual(48);
        }

        await navigation.evaluate((element) => {
          element.scrollLeft = element.scrollWidth;
        });
        const navigationBounds = await navigation.boundingBox();
        const mainChatBounds = await navigation.getByRole("button", {
          name: "Main chat",
          exact: true
        }).boundingBox();
        expect(mainChatBounds?.x).toBeGreaterThanOrEqual(navigationBounds?.x || 0);
        expect((mainChatBounds?.x || 0) - (navigationBounds?.x || 0)).toBeLessThan(12);

        await navigation.getByRole("button", { name: "Main chat", exact: true }).click();
        await expect(workspace).not.toBeVisible();
        await expect(sessionChat(page)).toBeFocused();
        await page.getByLabel("Message AI assistant").fill("Continue in the main conversation.");
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        await expect.poll(() => messages).toHaveLength(1);
        // The hidden temporary message is delivered and answered while Main chat is shown.
        hiddenWork.resolve();
        await expect.poll(() => captured.temporaryTurns.length).toBe(1);

        await openTemporaryAiWorkspace(page);
        await expect(workspace).toBeVisible();
        const unreadTask = navigation.getByRole("button", { name: "Temporary 1: unread messages", exact: true });
        await expect(unreadTask).toBeVisible();
        await expect(navigation.getByRole("button", { name: "Temporary 2", exact: true })).toHaveAttribute(
          "aria-current",
          "page"
        );
        await unreadTask.click();
        await expect(workspace.getByText("Temporary recovery complete.", { exact: true })).toBeVisible();
        await expect(navigation.getByRole("button", { name: "Temporary 1", exact: true })).toHaveAttribute(
          "aria-current",
          "page"
        );

        await navigation.getByRole("button", { name: "Close Temporary 1", exact: true }).click();
        await expect.poll(() => captured.temporaryDeletes).toBe(1);
        await expect(workspace).toBeVisible();
        await expect(navigation.getByRole("button", { name: "Temporary 1", exact: true })).toHaveCount(0);
        await expect(navigation.getByRole("button", { name: "Temporary 2", exact: true })).toBeVisible();
        expect(captured.temporaryCreates).toHaveLength(2);
        expect(captured.temporaryTurns).toHaveLength(1);
        expect(captured.temporaryTurns[0]).toEqual(expect.objectContaining({
          message: "Inspect this without changing it."
        }));
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      } finally {
        hiddenWork.resolve();
      }
    });
  });

  for (const width of [960, 1600]) {
    temporaryTest(`keeps Main chat navigation stable at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ height: 900, width });
      await mockDirectChat(page, { temporaryOwner: true });
      await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
      await openTemporaryAiWorkspace(page);

      const workspace = page.getByRole("region", { name: "Temporary AI workspace" });
      const navigation = workspace.getByRole("navigation", {
        name: "Main and temporary conversations"
      });
      // Opening reads the saved chats before it starts Temporary 1, and a New
      // clicked before that read ends becomes the first chat itself. This test
      // keeps two chats, so it waits for Temporary 1 before asking for another.
      await expect(navigation.getByRole("button", { name: "Temporary 1", exact: true })).toHaveAttribute(
        "aria-current",
        "page"
      );
      await navigation.getByRole("button", { name: "New temporary AI task", exact: true }).click();
      await expect(navigation.getByRole("button", { name: "Temporary 2", exact: true })).toHaveAttribute(
        "aria-current",
        "page"
      );
      await navigation.getByRole("button", { name: "Main chat", exact: true }).click();
      await expect(workspace).not.toBeVisible();
      await expect(sessionChat(page)).toBeFocused();

      await openTemporaryAiWorkspace(page);
      await expect(navigation.getByRole("button", { name: "Temporary 1", exact: true })).toBeVisible();
      await expect(navigation.getByRole("button", { name: "Temporary 2", exact: true })).toHaveAttribute(
        "aria-current",
        "page"
      );
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    });
  }

  for (const width of [390, 1600]) {
    hintTest(`renders numbered question Markdown at ${width}px`, async ({ page, hintRealtime }, testInfo) => {
      await page.setViewportSize({ height: 900, width });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const assistantPrompt = [
        "Recorded all three, including **no admin approval for roster conflicts**.",
        "[1] After an online booking is confirmed, should it **remain yellow** to show that it originated online?",
        "Possible answers:",
        "- **Yes**, keep `yellow` (Recommended)",
        "- No, use the [billing guide](docs/billing.md)",
        "[2] Does the owner's **“Invoiced” switch** mean the existing monthly-billing preference?",
        "[3] Should the **10% VIP discount** use `vip_discount`, keeping <b>literal HTML</b> and [unsafe](javascript:alert) as text?"
      ].join("\n");
      await mockDirectChat(page, { includeWorktreePaths: true });
      hintRealtime.state.conversationLog = [{
        assistant: { at: "2026-08-14T01:03:00.000Z", role: "assistant", text: assistantPrompt },
        turnId: "turn-markdown-questions"
      }, {
        user: { at: "2026-08-14T01:04:00.000Z", role: "user", text: "[1] Yes\n[2] Please clarify\n[3] Yes" },
        turnId: "turn-markdown-answers"
      }];
      const openedPaths: string[] = [];
      // A file link first asks the server which Files area holds the path; this one is in the session's source.
      await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/files/locate`, (route) => fulfillJson(route, {
        ok: true, area: "repo", path: new URL(route.request().url()).searchParams.get("path") || "", type: "file"
      }));
      await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/source-editor/file`, async (route) => {
        const path = new URL(route.request().url()).searchParams.get("path") || "";
        openedPaths.push(path);
        await fulfillJson(route, { ok: true, file: { path, text: "# Billing guide", hash: "billing-guide" } });
      });

      await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
      const questions = page.locator(".assistant-transcript__questions");
      await expect(questions).toBeVisible();
      await expect(questions.locator(".assistant-transcript__question-number")).toHaveText(["1", "2", "3"]);
      await expect(questions.locator(".assistant-transcript__question-text strong")).toHaveText([
        "remain yellow", "“Invoiced” switch", "10% VIP discount"
      ]);
      await expect(questions.locator("code")).toHaveText(["yellow", "vip_discount"]);
      await expect(questions.locator(".assistant-transcript__question-choices strong")).toHaveText("Yes");
      await expect(questions).toContainText("Recommended");
      await expect(questions).not.toContainText("**");
      await expect(questions).toContainText("<b>literal HTML</b>");
      await expect(questions.locator("b, a[href^='javascript:']")).toHaveCount(0);
      expect(await questions.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
      await page.screenshot({ path: testInfo.outputPath("numbered-questions.png") });

      await questions.getByRole("link", { name: "billing guide" }).click();
      await expect.poll(() => openedPaths).toContain("docs/billing.md");
      await expect(page).toHaveURL(new RegExp(`${DASHBOARD_PATH}/files`));
      expect(errors).toEqual([]);
    });
  }

  hintTest("submits assistant numbered questions through the same chat endpoint", async ({ page, hintRealtime }) => {
    const messages = hintRealtime.state.messages;
    const assistantPrompt = [
      "Picking up the three unanswered questions:",
      "[1] Should VIP status be checked **at checkout**, so an existing unpaid, uninvoiced booking receives the discount even if the owner became VIP after booking? Manual final-price overrides would still take precedence.",
      "[2] During the **one-hour crate-drying gap**, should both washer and groomer be free to work on other dogs?",
      "[3] What should happen if someone assigns a dog marked **“not suitable for trainees”** to a junior groomer or washer?"
    ].join("\n\n");
    await mockDirectChat(page);
    hintRealtime.state.conversationLog = [{
      assistant: {
        at: "2026-08-14T01:03:00.000Z",
        role: "assistant",
        text: assistantPrompt
      },
      turnId: "turn-numbered-questions"
    }];

    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);

    await page.getByRole("textbox", { name: /^\[1\] Should VIP status/ }).fill("Yes, keep manual overrides.");
    await page.getByRole("textbox", { name: /^\[2\] During the/ }).fill("Yes, both can work.");
    await page.getByRole("textbox", { name: /^\[3\] What should happen/ }).fill("Show a warning.");
    await page.getByRole("button", { name: "Send message" }).click();

    await expect.poll(() => messages).toHaveLength(1);
    expect(messages[0]).toEqual(expect.objectContaining({
      displayMessage: "[1] Yes, keep manual overrides.\n[2] Yes, both can work.\n[3] Show a warning.",
      message: "[1] Yes, keep manual overrides.\n[2] Yes, both can work.\n[3] Show a warning."
    }));
  });

  for (const width of [390, 960, 1600]) {
    hintTest(`preserves manual conversation reading and resumes follow deliberately at ${width}px`, async ({ page, hintRealtime }) => {
      await page.setViewportSize({ height: 844, width });
      const conversationLog = hintRealtime.state.conversationLog;
      conversationLog.push(...Array.from({ length: 24 }, (_value, index) => scrollTestTurn(index + 1)));
      // The conversation owner publishes each new or growing turn as it arrives.
      const publish = (turn: Record<string, unknown>) => {
        if (!conversationLog.includes(turn)) conversationLog.push(turn);
        hintRealtime.sessionChanged("codex-app-server-commentary", { conversationLogPatch: { type: "upsert-turn", turn } }, { summary: false });
      };
      await mockDirectChat(page);
      await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);

      const body = sessionChat(page).locator(".assistant-transcript__body");
      await expect(body).toBeVisible();
      await expect(body).toHaveAttribute("tabindex", "0");
      await expect(body).toHaveAttribute("aria-label", "Conversation messages");
      await expect.poll(() => conversationDistanceFromBottom(body)).toBeLessThanOrEqual(48);

      await detachConversation(body, 480, width === 390 ? "touch" : "wheel");
      publish(scrollTestTurn(25, {
        role: "user",
        text: "A collaborator added a remote message while this reader was reviewing history."
      }));
      await expect(page.getByText(/collaborator added a remote message/iu)).toBeVisible();
      await expect.poll(() => conversationDistanceFromBottom(body)).toBeGreaterThan(200);
      await expectSteady(async () => await conversationDistanceFromBottom(body) > 200, true, 180);

      // The reader returns to the end with downward input (a wheel down, or a
      // finger moving up the screen), which resumes following.
      await body.evaluate((element, inputMethod) => {
        const box = element.getBoundingClientRect();
        const touch = (clientY: number) => [new Touch({ identifier: 1, target: element, clientX: box.left + box.width / 2, clientY })];
        if (inputMethod === "touch") {
          element.dispatchEvent(new TouchEvent("touchstart", { bubbles: true, touches: touch(box.bottom - 20), changedTouches: touch(box.bottom - 20) }));
          element.dispatchEvent(new TouchEvent("touchmove", { bubbles: true, touches: touch(box.top + 20), changedTouches: touch(box.top + 20) }));
        } else {
          element.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: element.scrollHeight }));
        }
        element.scrollTop = element.scrollHeight;
        element.dispatchEvent(new Event("scroll", { bubbles: true }));
      }, width === 390 ? "touch" : "wheel");
      publish({
        system: {
          at: "2026-08-24T10:30:00.000Z",
          messageId: "system-follow",
          role: "system",
          text: "The session is ready for its next instruction."
        },
        turnId: "turn-system-follow"
      });
      await expect(page.getByText("The session is ready for its next instruction.", { exact: true })).toBeVisible();
      await expect.poll(() => conversationDistanceFromBottom(body)).toBeLessThanOrEqual(48);

      const streamingTurn = scrollTestTurn(26, {
        role: "assistant",
        text: "The first streamed commentary update is visible."
      });
      delete streamingTurn.assistant;
      streamingTurn.commentary = [{
        at: "2026-08-24T10:31:00.000Z",
        messageId: "stream-commentary-1",
        role: "commentary",
        text: "The first streamed commentary update is visible."
      }];
      publish(streamingTurn);
      await expect(page.getByText("The first streamed commentary update is visible.", { exact: true })).toBeVisible();
      await expect.poll(() => conversationDistanceFromBottom(body)).toBeLessThanOrEqual(48);

      await body.focus();
      const keyboardStart = await body.evaluate((element) => element.scrollTop);
      // The transcript marks keyboard reading in its own capture-phase keydown
      // listener. Chromium sometimes drops a PageUp's native scroll, so after
      // that listener the test moves the reader itself, a fixed 200 px per
      // press, and waits for the resulting scroll event. The reader stays
      // clear of the top, where older history would load and move scrollTop.
      await body.evaluate((element) => {
        let presses = 0;
        (window as any).__keyboardScrolled = new Promise<void>((resolve) => {
          element.addEventListener("keydown", (event) => {
            if (event.key !== "PageUp") return;
            event.preventDefault();
            presses += 1;
            element.scrollTop -= 200;
          });
          element.addEventListener("scroll", () => {
            if (presses === 2) resolve();
          });
        });
      });
      await page.keyboard.press("PageUp");
      await page.keyboard.press("PageUp");
      await page.evaluate(() => (window as any).__keyboardScrolled);
      expect(await body.evaluate((element) => element.scrollTop)).toBeLessThan(keyboardStart - 20);
      expect(await conversationDistanceFromBottom(body)).toBeGreaterThan(100);
      streamingTurn.commentary.push({
        at: "2026-08-24T10:31:10.000Z",
        messageId: "stream-commentary-2",
        role: "commentary",
        text: "A second progress update arrived after keyboard navigation."
      });
      streamingTurn.assistant = {
        at: "2026-08-24T10:31:20.000Z",
        messageId: "stream-final",
        role: "assistant",
        text: "This final assistant update arrived after keyboard navigation."
      };
      publish(streamingTurn);
      await expect(page.getByText("This final assistant update arrived after keyboard navigation.", { exact: true })).toBeVisible();
      // Layout has settled once the transcript keeps its height for a frame.
      await body.evaluate((element) => new Promise<void>((resolve) => {
        let height = -1;
        const settle = () => {
          if (element.scrollHeight === height) resolve();
          else { height = element.scrollHeight; requestAnimationFrame(settle); }
        };
        requestAnimationFrame(settle);
      }));
      expect(await conversationDistanceFromBottom(body)).toBeGreaterThan(100);

      await page.getByLabel("Message AI assistant").fill("Resume following after my accepted message.");
      await page.getByRole("button", { name: "Send message" }).click();
      await expect(page.getByText("Resume following after my accepted message.", { exact: true })).toBeVisible();
      await expect.poll(() => conversationDistanceFromBottom(body)).toBeLessThanOrEqual(48);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    });
  }

  hintTest("keeps the visible history anchor through a slow older-page response", async ({ page, hintRealtime }) => {
    // The conversation owner serves the latest ten messages (turns 6–10) first,
    // then the older ones.
    hintRealtime.state.conversationLog = Array.from({ length: 10 }, (_value, index) => scrollTestTurn(index + 1));
    const olderPage = Promise.withResolvers<void>();
    await mockDirectChat(page);
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);

    const body = sessionChat(page).locator(".assistant-transcript__body");
    await expect(body).toBeVisible();
    await expect.poll(() => conversationDistanceFromBottom(body)).toBeLessThanOrEqual(48);
    hintRealtime.state.beforeConversationRead = () => olderPage.promise;
    await body.evaluate((element) => {
      element.dispatchEvent(new WheelEvent("wheel", {
        bubbles: true,
        deltaY: -1_000
      }));
      element.scrollTop = 0;
      element.dispatchEvent(new Event("scroll", { bubbles: true }));
    });
    const visibleAnchor = page.getByText("User message 6. A deliberately detailed update", {
      exact: false
    });
    await expect(visibleAnchor).toBeVisible();
    await expect(page.getByRole("button", { name: "Loading older messages…" })).toBeVisible();
    const anchorBefore = await visibleAnchor.boundingBox();
    olderPage.resolve();
    await expect(page.getByText("User message 1. A deliberately detailed update", {
      exact: false
    })).toHaveCount(1);
    const anchorAfter = await visibleAnchor.boundingBox();
    expect(Math.abs((anchorAfter?.y || 0) - (anchorBefore?.y || 0))).toBeLessThanOrEqual(2);
  });
});

async function mockDirectChat(page: Page, {
  additionalSessionIds = [],
  additionalSessionNames = [],
  agentActive = false,
  agentTurn = null,
  creation = {},
  includeWorktreePaths = false,
  onSave = () => undefined,
  sessionMetadata = {},
  temporaryOwner = false,
  workState = {
    operation: null,
    unsaved: true,
    updateOperation: null
  }
}: {
  additionalSessionIds?: string[];
  // Each additional session's name, by its place; "Second session", then "Session 3" and on, where none is given.
  additionalSessionNames?: string[];
  agentActive?: boolean;
  agentTurn?: Record<string, unknown> | null;
  creation?: Record<string, unknown>;
  includeWorktreePaths?: boolean;
  onSave?: (body: Record<string, unknown>, sessionId: string) => unknown | Promise<unknown>;
  sessionMetadata?: Record<string, unknown>;
  // True in a temporaryTest, whose conversation owner serves Temporary AI.
  temporaryOwner?: boolean;
  workState?: Record<string, unknown>;
} = {}) {
  await mockProjectGateReady(page);
  const session = directSession({
    agentActive,
    agentTurn,
    includeWorktreePaths,
    metadata: sessionMetadata
  });
  const sessions = [
    session,
    ...additionalSessionIds.map((sessionId, index) => directSession({
      agentActive: false,
      includeWorktreePaths,
      sessionId,
      sessionName: additionalSessionNames[index] || (index === 0 ? "Second session" : `Session ${index + 2}`)
    }))
  ];
  let selectedSessionId = SESSION_ID;

  await routeApiEndpoint(page, "/vibe64/sessions", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();

    if (method === "GET" && url.pathname.endsWith("/assistant-access")) {
      await fulfillJson(route, {
        accessLabel: "Workspace use",
        available: true,
        canRequestMessage: false,
        canUse: true,
        ok: true,
        ownerOnly: false,
        // Repairs run on the Fix it with AI role.
        purposes: { fix: { available: true } }
      });
      return;
    }
    if (method === "PUT" && url.pathname.endsWith("/current")) {
      const body = requestBodyWithoutOrigin(request);
      selectedSessionId = String(body.sessionId || SESSION_ID);
      await fulfillJson(route, {
        ok: true,
        sessionId: selectedSessionId
      });
      return;
    }
    if (method === "POST" && url.pathname.endsWith("/save")) {
      const body = requestBodyWithoutOrigin(request);
      const requestSessionId = sessionIdFromApiPath(url.pathname) || selectedSessionId;
      await onSave(body, requestSessionId);
      await fulfillJson(route, {
        ok: true,
        operation: {
          events: [{ message: "Saved to the canonical project repository." }],
          status: "succeeded"
        },
        sessionId: requestSessionId,
        status: "saved"
      });
      return;
    }
    if (url.pathname.includes("/temporary-conversations")) {
      if (temporaryOwner) {
        await route.fallback();
        return;
      }
      // Without a temporary conversation owner the session has no temporary chats.
      if (method === "GET" && url.pathname.endsWith("/temporary-conversations")) {
        await fulfillJson(route, { conversations: [], ok: true });
        return;
      }
      await route.fulfill({ status: 404, json: { error: "Temporary AI is not part of this scenario.", ok: false } });
      return;
    }
    if (method === "GET" && url.pathname.endsWith("/work")) {
      await fulfillJson(route, {
        destination: { sessionId: sessionIdFromApiPath(url.pathname), mode: "managed_git", repository: "example-target-app", branch: "main" },
        ...workState,
        ok: true
      });
      return;
    }
    if (method === "GET" && /\/sessions\/[^/]+$/u.test(url.pathname)) {
      const requestSessionId = sessionIdFromApiPath(url.pathname) || selectedSessionId;
      const requestedSession = sessions.find(({ sessionId }) => sessionId === requestSessionId) || session;
      await fulfillJson(route, {
        ...requestedSession,
        ok: true
      });
      return;
    }
    await fulfillJson(route, {
      creation: {
        canCreate: true,
        mode: "direct",
        ...creation
      },
      limits: {
        openSessionCount: 1
      },
      ok: true,
      sessions
    });
  }, { prefix: true });
}

function scrollTestTurn(index: number, {
  role = "assistant",
  text = ""
}: {
  role?: "assistant" | "user";
  text?: string;
} = {}) {
  const id = `turn-${index}`;
  const user = {
    at: `2026-08-24T10:${String(index % 60).padStart(2, "0")}:00.000Z`,
    messageId: `${id}-user`,
    role: "user",
    text: role === "user" && text
      ? text
      : `User message ${index}. ${SCROLL_TEST_COPY}`
  };
  return {
    ...(role === "assistant"
      ? {
          assistant: {
            at: `2026-08-24T10:${String(index % 60).padStart(2, "0")}:30.000Z`,
            messageId: `${id}-assistant`,
            role: "assistant",
            text: text || `Assistant message ${index}. ${SCROLL_TEST_COPY}`
          }
        }
      : {}),
    turnId: id,
    user
  };
}

async function conversationDistanceFromBottom(locator: Locator) {
  return locator.evaluate((element) => Math.max(
    0,
    element.scrollHeight - element.scrollTop - element.clientHeight
  ));
}

async function detachConversation(
  locator: Locator,
  distanceFromBottom: number,
  method: "touch" | "wheel" = "wheel"
) {
  await locator.evaluate((element, { distance, method: inputMethod }) => {
    // A touch move carries its touch, as the page's touch listeners expect.
    const box = element.getBoundingClientRect();
    const touch = () => [new Touch({ identifier: 1, target: element,
      clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 })];
    element.dispatchEvent(inputMethod === "touch"
      ? new TouchEvent("touchmove", { bubbles: true, touches: touch(), changedTouches: touch() })
      : new WheelEvent("wheel", {
          bubbles: true,
          deltaY: -distance
        }));
    element.scrollTop = Math.max(
      0,
      element.scrollHeight - element.clientHeight - distance
    );
    element.dispatchEvent(new Event("scroll", { bubbles: true }));
  }, {
    distance: distanceFromBottom,
    method
  });
}

function directSession({
  agentActive = false,
  agentTurn = null,
  includeWorktreePaths = false,
  metadata = {},
  sessionId = SESSION_ID,
  sessionName = "Direct chat"
}: {
  agentActive?: boolean;
  agentTurn?: Record<string, unknown> | null;
  includeWorktreePaths?: boolean;
  metadata?: Record<string, unknown>;
  sessionId?: string;
  sessionName?: string;
} = {}) {
  const createdAt = "2026-08-14T00:00:00.000Z";
  const sessionRoot = sessionRuntimeRoot(sessionId);
  const sourcePath = includeWorktreePaths
    ? `/workspace/vibe64-sources/sessions/active/${sessionId}/source`
    : `${sessionRoot}/source`;
  return {
    agentRuns: [],
    agentSession: {
      identity: null,
      providerId: "codex",
      terminal: null,
      thread: {
        id: "thread-direct-chat"
      },
      transportId: "codex_app_server",
      turn: agentTurn || { active: agentActive },
      workdir: sourcePath
    },
    backgroundTasks: [],
    companion: {
      id: "genesis",
      label: "Genesis"
    },
    conversationLogRoot: `${sessionRoot}/conversation-log`,
    manifest: {
      createdAt,
      product: "vibe64",
      revision: 1,
      schemaVersion: 1,
      sessionId: SESSION_ID,
      updatedAt: createdAt
    },
    metadata: {
      ...(includeWorktreePaths
        ? {
            source_kind: "session_clone",
            source_path: sourcePath,
            source_path_authority: "managed_session_source"
          }
        : {}),
      ...metadata
    },
    revision: 1,
    sessionId,
    sessionName,
    sessionRoot,
    sourcePath,
    sourceReady: true,
    stateRoot: `${sessionRoot}/state`,
    status: "active",
    targetRoot: "/workspace/example-target-app",
    updatedAt: createdAt
  };
}

function sessionIdFromApiPath(pathname: string) {
  return decodeURIComponent(pathname.match(/\/sessions\/([^/]+)/u)?.[1] || "");
}

function requestBodyWithoutOrigin(request: Request) {
  const {
    originId: _originId,
    ...body
  } = (request.postDataJSON() || {}) as Record<string, unknown>;
  return body;
}

async function fulfillJson(route: Route, payload: unknown) {
  await route.fulfill({
    body: JSON.stringify(payload),
    contentType: "application/json"
  });
}

// Main chat reads its goal from the conversation owner (the hint fixture).
function codexGoalView(goal: Record<string, unknown> | null) {
  return { status: "available", goal, target: { segmentId: "codex:thread-direct-chat", capabilities: {
    goals: true, goalBudgets: true, goalCommands: Object.fromEntries(["set", "pause", "resume", "cancel"]
      .map(action => [action, { delivery: "control", interruptsTurn: false }]))
  } } };
}

// A Models choice on the fixture catalogue's revision.
function modelSelection(engineId: string, modelProviderId: string, modelId: string, selectionSource = "recommended") {
  return { schema: "vibe64.assistant-selection.v1", engineId, agentId: engineId, modelProviderId, modelId, variantId: "high",
    catalogRevision: `sha256:${"a".repeat(64)}`, selectionSource };
}

// Models' setups: each owner role's state, and no separate setup for others.
function ownerSetups(roleState: (role: string) => Record<string, unknown>) {
  return { owner: { roles: Object.fromEntries(["senior", "junior", "router", "colleague", "fix", "explain", "quickHelper"]
    .map(role => [role, roleState(role)])) }, nonOwner: { roles: {} } };
}

// Account menu, then Account settings, then its AI Accounts tab.
async function openAiAccounts(page: Page) {
  await page.getByRole("button", { name: "Account menu", exact: true }).click();
  await page.locator(".vibe64-auth-settings__menu").getByText("Account settings", { exact: true }).click();
  await page.getByRole("tab", { name: "AI Accounts", exact: true }).click();
}

for (const width of [320, 390, 820, 1280, 2048]) {
  colleagueHostTest(`@colleague-mobile session Send remains usable beside Colleague at ${width}px`, async ({ page, hintRealtime }, info) => {
    test.skip(process.env.VIBE64_E2E_COLLEAGUE_HOST !== "1", "Requires a composed host with Colleague mounted.");
    await page.setViewportSize({ width, height: 844 });
    const sent = hintRealtime.state.messages;
    await mockDirectChat(page);
    await mockColleagueHostSettings(page);
    await routeColleagueVoice(page);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
    const composer = page.getByLabel("Message AI assistant");
    await expect(composer).toBeVisible();
    const launcher = page.getByRole("button", { name: "Open Colleague", exact: true });
    await expect(launcher).toBeVisible();
    await composer.fill("A session message with Colleague minimized");
    await page.getByRole("button", { name: "Send message", exact: true }).click({ timeout: 10000 });
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0].message).toBe("A session message with Colleague minimized");
    await expect(page.getByTestId("jskit-shell-app-bar").getByRole("button", { name: "Open Colleague" })).toBeVisible();
    // Colleague's voice controls stay with its conversation while it is minimized.
    const colleague = page.getByRole("complementary", { name: "Colleague", exact: true });
    const talk = colleague.getByRole("button", { name: "Talk", exact: true });
    await expect(talk).not.toBeVisible();
    await composer.fill("Keep the session draft");
    await launcher.focus();
    await page.keyboard.press("Enter");
    const colleagueDraft = page.getByLabel("Message Colleague", { exact: true });
    await expect(colleagueDraft).toBeVisible();
    await colleagueDraft.fill("Keep the Colleague draft");
    await expect(talk).toBeVisible();
    const panel = colleaguePanel(page, width);
    await expect(panel).toBeVisible();
    await page.screenshot({ path: info.outputPath(`colleague-${width}.png`), animations: "disabled" });
    if (width < 600) {
      expect(await panel.locator(".conversation-dialog__surface").boundingBox()).toEqual({ x: 0, y: 0, width, height: 844 });
    } else {
      // The drawer sits beside the session, whose Send stays usable to its left.
      const box = await panel.boundingBox();
      expect(Math.round(box!.width)).toBe(380);
      expect(Math.round(box!.x + box!.width)).toBe(width);
      expect(Math.round(box!.y + box!.height)).toBe(844);
      const send = page.getByRole("button", { name: "Send message", exact: true });
      await expect(send).toBeEnabled();
      const sendBox = await send.boundingBox();
      expect(sendBox!.x + sendBox!.width).toBeLessThanOrEqual(box!.x);
    }
    await page.setViewportSize({ width, height: 500 });
    await expect(page.getByRole("button", { name: "Send to Colleague", exact: true })).toBeInViewport();
    await expect(panel.getByRole("button", { name: "Close Colleague", exact: true })).toBeInViewport();
    await page.keyboard.press("Escape");
    await expect(panel).not.toBeVisible();
    await expect(launcher).toBeFocused();
    await expect(composer).toHaveValue("Keep the session draft");
    await launcher.click();
    await expect(colleagueDraft).toHaveValue("Keep the Colleague draft");
    await panel.getByRole("button", { name: "Close Colleague", exact: true }).click();
    await expect(panel).not.toBeVisible();
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect.poll(() => sent.length).toBe(2);
    expect(errors).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
  });
}

hintTest("@mobile-preview-resources hides meters only in mobile Preview", async ({ page }, info) => {
  test.skip(process.env.VIBE64_E2E_COLLEAGUE_HOST !== "1", "Requires the composed host project shell.");
  await page.setViewportSize({ width: 390, height: 720 });
  await mockDirectChat(page);
  await page.route("**/api/vibe64/colleague**", route => fulfillJson(route, { ok: true, messages: [], status: "ready" }));
  await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
  const meters = page.getByRole("button", { name: /Show CPU and RAM activity/ });
  await expect(meters).toBeVisible();
  await page.getByRole("button", { name: "Show project", exact: true }).click();
  await expect(meters).toBeVisible();
  await page.getByRole("button", { name: "Go to preview", exact: true }).click();
  await expect(meters).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open Colleague", exact: true })).toBeInViewport();
  await page.screenshot({ path: info.outputPath("mobile-preview-header.png"), animations: "disabled" });
  await page.getByRole("button", { name: "Show chat", exact: true }).click();
  await expect(meters).toBeVisible();
  await page.getByRole("button", { name: "Show project", exact: true }).click();
  await expect(meters).toHaveCount(0);
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(meters).toBeVisible();
});

for (const width of [320, 390, 820]) {
  colleagueHostTest(`@colleague-hold touch recording previews text before Send or Discard at ${width}px`, async ({ page, hintRealtime }, info) => {
    test.skip(process.env.VIBE64_E2E_COLLEAGUE_HOST !== "1", "Requires a composed Colleague host.");
    await page.setViewportSize({ width, height: 720 });
    await mockDirectChat(page);
    // What Colleague accepted, as its owner received it.
    const sent = hintRealtime.colleague!.sent;
    await mockColleagueHostSettings(page);
    await fakeMicrophone(page);
    await routeColleagueVoice(page);
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
    const launcher = page.getByRole("button", { name: "Open Colleague", exact: true });
    await expect(launcher).toBeVisible();
    const touch = await page.context().newCDPSession(page);
    const panel = colleaguePanel(page, width);
    const colleague = page.getByRole("complementary", { name: "Colleague", exact: true });
    // The held words are an unsent message in Colleague's own conversation.
    const review = colleague.locator(".assistant-transcript__message--pending");
    const buttons = { Discard: review.getByRole("button", { name: "Discard unsent message", exact: true }),
      Send: review.getByRole("button", { name: "Send", exact: true }) };
    for (const action of ["Discard", "Send"] as const) {
      const box = await launcher.boundingBox();
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 }] });
      // Holding opens Colleague on the words heard so far, which cannot be sent yet.
      await expect(panel).toBeVisible();
      await expect(review.getByText("Please inspect", { exact: true })).toBeVisible();
      await expect(buttons.Send).toHaveCount(0);
      if (action === "Send") await page.screenshot({ path: info.outputPath(`voice-holding-${width}.png`), animations: "disabled" });
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      // Releasing finishes the words for review; nothing is sent before Send.
      await expect(review.getByText("Please inspect this project.", { exact: true })).toBeVisible();
      expect(sent).toHaveLength(0);
      await expect(buttons[action]).toBeInViewport();
      const reviewBox = await review.boundingBox();
      for (const button of await review.getByRole("button").all()) {
        expect((await touchTarget(button)).height).toBeGreaterThanOrEqual(48);
        const target = await button.boundingBox();
        expect(target!.x + target!.width).toBeLessThanOrEqual(reviewBox!.x + reviewBox!.width);
      }
      if (action === "Send") await page.screenshot({ path: info.outputPath(`voice-review-${width}.png`), animations: "disabled" });
      await buttons[action].click();
      await expect(review).toHaveCount(0);
      if (action === "Discard") {
        expect(sent).toHaveLength(0);
        // The launcher records again once Colleague is closed.
        await panel.getByRole("button", { name: "Close Colleague", exact: true }).click();
        await expect(panel).not.toBeVisible();
      }
    }
    await expect.poll(() => sent.length).toBe(1);
    expect(sent[0].message).toBe("Please inspect this project.");
    // Colleague answers in its conversation, from the fixed local reply.
    await expect(colleague.getByRole("region", { name: "Conversation history", exact: true }).getByText("Looking now.", { exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

// A practice project is named by its lesson, not its training-<attempt> slug,
// and on a phone the project name, the open session's controls, the pane switch
// and the account/Colleague buttons share the app bar without overlapping or
// being clipped, with the chat shown and with the project pane shown. "session"
// opens a practice session with its new-session button; "repository" adds the
// local Git branch control and the GitHub actor, the fullest phone header.
const PRACTICE_SLUG = `training-${"0123456789abcdef".repeat(2)}`;
for (const [width, header] of [320, 360, 390, 540].flatMap(width => [[width, "session"], [width, "repository"]] as const)) {
  test(`@phone-header practice project name fits the phone app bar at ${width}px with the ${header} controls`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 800 });
    // The L plate's one-off pop overhangs the project name while it plays; this test measures the header at rest.
    await page.emulateMedia({ reducedMotion: "reduce" });
    const repository = header === "repository";
    await mockDirectChat(page, {
      creation: { showCreateAction: true },
      sessionMetadata: repository ? { source_remote_url: "https://github.com/example/practice.git", session_git_command_actor_scope: "local" } : {}
    });
    const practiceProject = { ...readyProjectSelectionPayload.projects[0], slug: PRACTICE_SLUG, runtime: { open: true },
      ...(repository ? { repositoryMode: "local_source" } : {}) };
    await routeApiEndpoint(page, "/vibe64/projects", route => fulfillJson(route, { ...readyProjectSelectionPayload,
      currentProject: practiceProject, projects: [practiceProject] }));
    // The header names a practice project by the lesson that owns it, from Learning mode.
    const attemptId = "01234567-89ab-cdef-0123-456789abcdef";
    await routeApiEndpoint(page, "/vibe64/training/learning-mode", route => fulfillJson(route, { ok: true, available: true,
      learningMode: { on: true, currentAttemptId: attemptId, lessonCode: "REFUSE-EMPTY-TITLES",
        lessonTitle: "Refuse empty titles", lessonStage: "project", practiceSlug: PRACTICE_SLUG } }));
    // The lesson's step bar, which holds the Lesson toggle on a phone.
    await routeApiEndpoint(page, `/vibe64/training/attempts/${attemptId}/lesson`, route => fulfillJson(route, { ok: true,
      lesson: { schemaVersion: 2, stage: "project", code: "REFUSE-EMPTY-TITLES", title: "Refuse empty titles",
        steps: [{ id: "refuse", title: "Refuse an empty title", required: true, bodyText: "Make Save refuse an empty title." }] },
      attempt: { attemptId, practiceSlug: PRACTICE_SLUG }, results: [], passedStepIds: [] }));
    await routeApiEndpoint(page, "/vibe64/repository/remote", route => fulfillJson(route, { ok: true, branch: "main",
      remotes: [{ name: "origin" }], upstream: "origin/main", push: "origin/main", incoming: 2, outgoing: 1 }));
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${BASE_URL}/app/project/${PRACTICE_SLUG}`);
    await expect(page.getByLabel("Message AI assistant")).toBeVisible();
    // The project's name is the bar's title, the page's one h1.
    const title = page.locator("[data-testid=jskit-shell-app-bar] h1");
    await expect(title).toHaveText("Practice: Refuse empty titles");
    await expect(title).not.toContainText(PRACTICE_SLUG);
    const sessionControls = {
      create: page.locator("#studio-home-shell-create-session .studio-ai-sessions__create-button"),
      ...(repository ? {
        branch: page.locator("#studio-home-shell-local-remotes .local-remotes__branch"),
        githubActor: page.locator("#studio-home-shell-github-actor .studio-home-shell-session-github-actor")
      } : {})
    };
    for (const pane of ["chat", "project"]) {
      if (pane === "project") await page.getByRole("button", { name: "Show project", exact: true }).click();
      await expect(page.locator(".studio-home-shell-chat-toggle")).toBeVisible();
      // The chat's session controls are in the bar with the chat; the project
      // pane gives the bar to Preview's controls and the pane switch.
      for (const control of Object.values(sessionControls)) {
        if (pane === "chat") await expect(control).toBeVisible();
        else await expect(control).toBeHidden();
      }
      if (repository && pane === "chat") {
        await expect(sessionControls.githubActor!).toHaveAttribute("title", "GitHub commands for this session run as local GitHub.");
        await expect(sessionControls.githubActor!).toHaveAccessibleName(/local GitHub/u);
      }
      const boxes = await page.evaluate(() => {
        const bar = document.querySelector("[data-testid=jskit-shell-app-bar]")!;
        // Each control's visible part: its rect cut by every clipping ancestor
        // inside the bar. The project name is measured through the wrapper that
        // clips it; the session controls must be shown whole.
        const visibleRect = (element: Element) => {
          const rect = element.getBoundingClientRect();
          let { left, right } = rect;
          for (let parent = element.parentElement; parent && parent !== bar.parentElement; parent = parent.parentElement) {
            if (getComputedStyle(parent).overflowX === "visible") continue;
            const clip = parent.getBoundingClientRect();
            left = Math.max(left, clip.left);
            right = Math.min(right, clip.right);
          }
          return { left: rect.left, right: rect.right, width: rect.width, height: rect.height,
            visibleLeft: left, visibleRight: Math.max(left, right) };
        };
        const parts: Record<string, string> = {
          plate: ".studio-app-shell-layout__learning-plate",
          lessonToggle: ".studio-home-shell-lesson-toggle",
          projectName: ".studio-home-shell-project-name",
          create: "#studio-home-shell-create-session .studio-ai-sessions__create-button",
          branch: "#studio-home-shell-local-remotes .local-remotes__branch",
          githubActor: "#studio-home-shell-github-actor .studio-home-shell-session-github-actor",
          chatToggle: ".studio-home-shell-chat-toggle",
          previewToolbar: ".studio-home-shell-preview-toolbar-host",
          paneSwitch: ".studio-home-shell-project-mobile-action",
          account: ".studio-app-shell-layout__top-right"
        };
        return Object.entries(parts).flatMap(([name, query]) => Array.from(bar.querySelectorAll(query)).map(element => ({
          name, ...visibleRect(element), shown: getComputedStyle(element).display !== "none"
        }))).filter(box => box.shown && box.width > 0 && box.height > 0);
      });
      await page.screenshot({ path: info.outputPath(`practice-header-${pane}-${width}.png`), animations: "disabled" });
      for (const name of Object.keys(sessionControls)) {
        expect(boxes.some(box => box.name === name), `${name} is in the app bar only with the chat pane`).toBe(pane === "chat");
      }
      // A phone shows one side at a time: its Lesson toggle is on the lesson
      // step bar on both sides, so the app bar keeps its phone budget.
      expect(boxes.some(box => box.name === "lessonToggle"), "the Lesson toggle is not in the phone app bar").toBe(false);
      await expect(page.locator("[data-test=learning-step-bar] [data-test=lesson-toggle]")).toBeVisible();
      // The name is readable, or (beside Preview's controls on the narrowest
      // phones, or beside the full repository controls below 540px) hidden
      // rather than squeezed to a sliver.
      const nameShownFrom = pane === "project" ? 390 : repository ? 540 : 0;
      if (width >= nameShownFrom) await expect(title).toBeVisible();
      if (await title.isVisible()) {
        const label = await title.evaluate(element => element.getBoundingClientRect().width);
        expect(label, `the project name stays readable with the ${pane} pane`).toBeGreaterThanOrEqual(44);
        // A phone's bar sets the name 0.375rem into its box, clear of what leads it.
        const inset = await title.evaluate(element => ({ start: Number.parseFloat(getComputedStyle(element).paddingInlineStart),
          rem: Number.parseFloat(getComputedStyle(document.documentElement).fontSize) }));
        expect(inset.start, `the project name keeps its phone inset with the ${pane} pane`).toBeCloseTo(0.375 * inset.rem, 2);
      }
      for (const box of boxes) {
        expect(box.left, `${box.name} starts inside the phone app bar`).toBeGreaterThanOrEqual(0);
        expect(box.right, `${box.name} ends inside the phone app bar`).toBeLessThanOrEqual(width + 0.5);
        if (Object.keys(sessionControls).includes(box.name)) {
          expect(box.visibleLeft, `${box.name} is not clipped on the left with the ${pane} pane`).toBeLessThanOrEqual(box.left + 0.5);
          expect(box.visibleRight, `${box.name} is not clipped on the right with the ${pane} pane`).toBeGreaterThanOrEqual(box.right - 0.5);
        }
      }
      const visible = boxes.filter(box => box.visibleRight - box.visibleLeft > 0.5);
      for (const [index, left] of visible.entries()) {
        for (const right of visible.slice(index + 1)) {
          const overlap = Math.min(left.visibleRight, right.visibleRight) - Math.max(left.visibleLeft, right.visibleLeft);
          expect(overlap, `${left.name} and ${right.name} do not overlap with the ${pane} pane`).toBeLessThanOrEqual(0.5);
        }
      }
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
}

for (const width of [390, 1280]) {
  hintTest(`@workflow-continue a waiting review's Continue reaches the session action and shows rejection at ${width}px`, async ({ page, hintRealtime }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const messageId = "original-review-request";
    const message = "Finish the agreed review.";
    const requests: Record<string, unknown>[] = [];
    hintRealtime.state.conversationLog = [{
      turnId: "000001", user: { role: "user", messageId, text: message },
      assistant: { role: "assistant", text: "The review is waiting for your choice." }
    }];
    await mockDirectChat(page);
    const session = { ...directSession(), metadata: {
      assistant_routing: JSON.stringify({ mode: "auto", ...SAVE_DEFAULTS }),
      assistant_routing_request: JSON.stringify({ schemaVersion: 8, messageId, input: { message },
        mode: "auto", resolvedMode: "senior", status: "waiting", delivery: "accepted", stage: "review",
        workflow: true, followup: { messageId: "review-followup", message: "Continue review." } })
    } };
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}`, route => fulfillJson(route, { ok: true, ...session }));
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/agent-message`, async route => {
      requests.push(requestBodyWithoutOrigin(route.request()));
      if (requests.length === 1) {
        await route.fulfill({ status: 409, contentType: "application/json",
          body: JSON.stringify({ ok: false, error: "Review could not continue. Try again." }) });
      } else await fulfillJson(route, { ok: true, delivered: true, messageId, sessionId: SESSION_ID });
    });
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
    // The review's next step above the message box: one Continue, which retries the waiting review.
    const continueReview = page.getByTestId("vibe64-next-step").getByRole("button", { name: "Continue", exact: true });
    await expect(continueReview).toBeVisible();
    await continueReview.click();
    await expect.poll(() => requests.length).toBe(1);
    expect(requests[0]).toMatchObject({ messageId, message, reviewAction: "retry" });
    await expect(page.getByRole("alert").filter({ hasText: "Review could not continue. Try again." })).toBeVisible();
    await expect(continueReview).toBeEnabled();
    await page.screenshot({ path: testInfo.outputPath(`continue-review-error-${width}.png`), animations: "disabled" });
    await continueReview.click();
    await expect.poll(() => requests.length).toBe(2);
    expect(requests[1]).toMatchObject({ messageId, message, reviewAction: "retry" });
    await expect(page.getByRole("alert").filter({ hasText: "Review could not continue. Try again." })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  });
}

for (const width of [390, 820, 1280]) {
  test(`@assistant-roles Main chat names each role's model and sends a missing Router to Models at ${width}px`, async ({ page }, info) => {
    const server = await assistantStatusServer();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    try {
      await page.setViewportSize({ width, height: 900 });
      const senior = { schema: "vibe64.assistant-selection.v1", ...ASSISTANT_CATALOG.engines[0].defaults, engineId: "codex",
        modelId: "gpt-6-astra", variantId: "xhigh", catalogRevision: ASSISTANT_CATALOG.engines[0].revision };
      const junior = { ...senior, variantId: "low" };
      const router = { ...junior, modelId: "gpt-6-luna", variantId: "medium" };
      server.state.conversationLog = [["senior", senior], ["junior", junior]].map(([role, model], index) => ({
        turnId: String(index + 1), user: { role: "user", text: `Question ${index + 1}` },
        assistant: { role: "assistant", text: `Answer ${index + 1}` },
        metadata: { assistantSelection: model, assistantRouting: { requestedMode: role, resolvedMode: role } }
      }));
      const session = server.state.session;
      session.agentSession.turn.active = false;
      Object.assign(session, { assistantSelection: junior });
      session.metadata.assistant_routing = JSON.stringify({ mode: "junior", autoSave: true });
      await routeApiEndpoint(page, `/vibe64/sessions/${session.sessionId}`, route => fulfillJson(route, { ok: true, ...session }));
      await routeApiEndpoint(page, `/vibe64/sessions/${session.sessionId}/assistant-selection`, async route => {
        // As the server does, a choice the request leaves out keeps the chat's own.
        session.metadata.assistant_routing = JSON.stringify({ ...JSON.parse(session.metadata.assistant_routing),
          ...route.request().postDataJSON().assistantRouting });
        await fulfillJson(route, { ok: true, ...session });
      });
      // Auto needs Senior, Junior and Router in the owner's setup.
      let routerChosen = true;
      let canConfigure = true;
      const decision = (effectiveSelection: Record<string, unknown>) => ({ available: true, effectiveSelection });
      await routeApiEndpoint(page, `/vibe64/sessions/${session.sessionId}/assistant-access`, route => fulfillJson(route, {
        ok: true, available: true, canUse: true, currentMode: JSON.parse(session.metadata.assistant_routing).mode,
        purposes: { senior: decision(senior), junior: decision(junior), review: decision(senior), ...(routerChosen
          ? { auto: { available: true }, request_routing: decision(router) }
          : { auto: { available: false, missingRoles: ["router"], message: "Auto needs a Router model. Choose one in Models." },
            request_routing: { available: false, message: "Choose a Router model in AI setup." } }) }
      }));
      const choices = [senior, router].map(model => ({ ...model, label: model.modelId, engineLabel: "Codex",
        providerLabel: "OpenAI", available: true, variants: [{ id: model.variantId, label: model.variantId }] }));
      const owner: Record<string, unknown> = { senior, junior, router };
      const routing = () => ({ ok: true, revision: 1, canConfigure, team: { available: false },
        engines: [{ engineId: "codex", label: "Codex", connected: true }],
        setups: ownerSetups(role => {
          const value = role === "router" && !routerChosen ? null : owner[role] ?? null;
          return { configured: Boolean(value), value, effective: value, recommendation: null, choices };
        }),
        viewer: { senior: { available: true } } });
      // The open session reads only the light main view; Models alone makes the full read.
      let mainReads = 0;
      let configurationReads = 0;
      await routeApiEndpoint(page, "/vibe64/accounts/model-routing", route => {
        if (new URL(route.request().url()).searchParams.get("view") === "main") {
          mainReads++;
          return fulfillJson(route, { ok: true, revision: 1, canConfigure, mainSelection: senior });
        }
        configurationReads++;
        return fulfillJson(route, routing());
      });
      await routeApiEndpoint(page, "/vibe64/accounts/model-routing/preview", route => fulfillJson(route, routing()));
      await page.goto(`${server.url}${DEVELOPMENT_PATH}`);
      await expect(page.getByLabel("Message AI assistant")).toBeVisible();
      for (const [role, thinking] of [["Senior", "xhigh"], ["Junior", "low"]]) {
        await expect(page.locator(".assistant-transcript__assistant-header").getByText(`${role} · Codex (gpt-6-astra ${thinking})`, { exact: true })).toBeVisible();
      }
      const trigger = page.getByRole("button", { name: /^Chat mode:/ });
      await expect(trigger).toHaveAttribute("aria-label", /^Chat mode: Junior\./);
      const toolbar = page.locator(".studio-autopilot__composer-actions");
      await expect(toolbar.getByRole("button").first()).toHaveAttribute("aria-label", /^Chat mode:/);
      await trigger.focus();
      await page.keyboard.press("Tab");
      await expect(toolbar.getByRole("button", { name: "Add to message", exact: true })).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(trigger).toBeFocused();
      await page.keyboard.press("Enter");
      const modes = page.getByRole("list", { name: "Choose chat mode" });
      await expect(modes.getByRole("button")).toHaveCount(3);
      await expect(modes.getByRole("button", { name: /^Senior/ })).toContainText("Codex (gpt-6-astra xhigh)");
      await expect(modes.getByRole("button", { name: /^Junior/ })).toContainText("Codex (gpt-6-astra low)");
      await expect(modes.getByRole("button", { name: /^Auto/ })).toContainText("Router: Codex (gpt-6-luna medium)");
      expect(mainReads).toBeGreaterThan(0);
      expect(configurationReads).toBe(0);
      // Chat settings hold Automatically save changes and Work in parallel in every main-chat mode; the passes after a plan
      // are ticked in Passes.
      const autoSave = page.getByRole("checkbox", { name: "Automatically save changes", exact: true });
      await expect(autoSave).toBeChecked();
      for (const retired of ["Automatically review changes", "Automatically deslop changes", "Automatically UI pass changes"]) {
        await expect(page.getByRole("checkbox", { name: retired, exact: true })).toHaveCount(0);
      }
      await expect(page.getByText("A plan's work is finished once its Review and Deslop completes it.", { exact: false })).toBeVisible();
      // Under it, Work in parallel, on by default, for the next request.
      await expect(page.getByRole("checkbox", { name: "Work in parallel", exact: true })).toBeChecked();
      await expect(page.getByText("For your next request: a running turn keeps what it started with.", { exact: false })).toBeVisible();
      await page.screenshot({ path: info.outputPath(`roles-${width}.png`), animations: "disabled" });
      await modes.getByRole("button", { name: /^Auto/ }).click();
      await expect(trigger).toHaveAttribute("aria-label", /^Chat mode: Auto\./);
      await expect(trigger).toHaveAttribute("aria-label", /Automatic save on$/);
      // Changing the mode keeps the chat's save choice as saved.
      await expect.poll(() => JSON.parse(session.metadata.assistant_routing)).toEqual({ mode: "auto", autoSave: true, workInParallel: true });
      // Turning save off asks first; Cancel keeps it on.
      await autoSave.click();
      const confirm = page.getByRole("dialog").filter({ hasText: "Turn off automatic save?" });
      await expect(confirm).toBeVisible();
      await confirm.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(autoSave).toBeChecked();
      await modes.getByRole("button", { name: /^Senior/ }).click();
      await expect(trigger).toHaveAttribute("aria-label", /^Chat mode: Senior\./);
      await expect(autoSave).toBeChecked();
      expect(JSON.parse(session.metadata.assistant_routing).mode).toBe("senior");

      routerChosen = false;
      await page.reload();
      await trigger.click();
      const auto = modes.getByRole("button", { name: /^Auto/ });
      await expect(auto).toHaveAttribute("aria-disabled", "true");
      await expect(auto).toContainText("Auto needs a Router model. Choose one in Models.");
      await page.getByRole("button", { name: "Models", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Models", exact: true });
      await expect.poll(() => configurationReads).toBe(1);
      const routerModel = dialog.getByRole("combobox", { name: "Router model", exact: true });
      await expect(routerModel).toBeFocused();
      await expect(routerModel).toBeInViewport();
      await page.screenshot({ path: info.outputPath(`router-missing-${width}.png`), animations: "disabled" });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(trigger).toBeFocused();

      canConfigure = false;
      await page.reload();
      await trigger.click();
      await expect(modes.getByRole("button", { name: /^Senior/ })).toBeVisible();
      await expect(page.getByRole("button", { name: "Models", exact: true })).toHaveCount(0);
      expect(configurationReads).toBe(1);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
      await server.close();
    }
  });
}

// The passes a plan runs and the UI pass end to end in the browser: the Passes
// After a plan and Deeply ticks, a plan's pass start notice, an explicit
// UI pass's reply, and the refusals main chat shows when a turn started or a goal
// is open. What the server decides from these messages is tested in
// tests/server/assistantRoutingLifecycle.test.js and assistantWorkflow.test.js.
// What the terminals' Send gives the conversation for a message routing refused
// before admission (serviceAssistant's notSentDeliveryError): a definite rejection.
function notSentRefusal(message: string, code: string, messageId: unknown) {
  return new AppError(409, message, { code, details: { delivery: { status: "not-sent", messageId } } });
}

async function uiPassWorld(page: Page, { width, preferences }: { width: number; preferences: Record<string, unknown> }) {
  const server = await assistantStatusServer();
  await page.setViewportSize({ width, height: 900 });
  const senior = { schema: "vibe64.assistant-selection.v1", ...ASSISTANT_CATALOG.engines[0].defaults, engineId: "codex",
    modelId: "gpt-6-astra", variantId: "xhigh", catalogRevision: ASSISTANT_CATALOG.engines[0].revision };
  const junior = { ...senior, variantId: "low" };
  const session = server.state.session;
  session.agentSession.turn.active = false;
  Object.assign(session, { assistantSelection: junior });
  session.metadata.assistant_routing = JSON.stringify(preferences);
  const saves: Record<string, unknown>[] = [];
  await routeApiEndpoint(page, `/vibe64/sessions/${session.sessionId}`, route => fulfillJson(route, { ok: true, ...session }));
  await routeApiEndpoint(page, `/vibe64/sessions/${session.sessionId}/assistant-selection`, async route => {
    const saved = route.request().postDataJSON().assistantRouting;
    saves.push(saved);
    // As the server does, a choice the request leaves out keeps the chat's own.
    session.metadata.assistant_routing = JSON.stringify({ ...JSON.parse(session.metadata.assistant_routing), ...saved });
    await fulfillJson(route, { ok: true, ...session });
  });
  const decision = (effectiveSelection: Record<string, unknown>) => ({ available: true, effectiveSelection });
  await routeApiEndpoint(page, `/vibe64/sessions/${session.sessionId}/assistant-access`, route => fulfillJson(route, {
    ok: true, available: true, canUse: true, currentMode: JSON.parse(session.metadata.assistant_routing).mode,
    purposes: { senior: decision(senior), junior: decision(junior), review: decision(senior), deslop: decision(senior),
      ui_pass: decision(senior), auto: { available: true }, request_routing: decision(junior) }
  }));
  await routeApiEndpoint(page, "/vibe64/accounts/model-routing", route =>
    fulfillJson(route, { ok: true, revision: 1, canConfigure: true, mainSelection: senior }));
  // Genesis's list, none run yet; the Speed pass offers no deep run, so it has no Deeply tick.
  const passes = GENESIS_PASSES.map((pass) => ({ ...pass, commitsSince: 3, snoozedUntil: "", dismissed: false,
    ...(pass.id === "speed-pass" ? { sinceBase: { ...pass.sinceBase, deep: null } } : {}) }));
  await routeApiEndpoint(page, `/vibe64/sessions/${session.sessionId}/passes`, route =>
    fulfillJson(route, { ok: true, sessionId: session.sessionId, unavailable: null, passes, recommendation: "" }));
  return { server, session, senior, saves };
}

/** The open plan, as the session's work-plan read gives it, at `step`. */
async function routePlan(page: Page, sessionId: string, step: Record<string, unknown>) {
  const text = "Status: active\n# Threads report\n\n- [x] Item 1\n- [x] Item 2\n- [ ] Item 3\n- [ ] Item 4\n- [ ] Item 5\n- [ ] Item 6\n";
  const current = { title: "Threads report", status: "active", revision: "a".repeat(64), progressRevision: "b".repeat(64), step,
    updatedAt: new Date().toISOString(), updatedHow: "updated", changedSince: { files: 0, more: false } };
  const total = Array.from(text).length;
  await routeApiEndpoint(page, `/vibe64/sessions/${sessionId}/work-plan`, route => fulfillJson(route, {
    ok: true, sessionId, available: true, status: "active", title: current.title, revision: current.revision,
    built: 2, checked: 2, total: 6, archiveId: "", current, history: [], text, progressRevision: current.progressRevision,
    progressAvailable: false, progressText: "", offset: 0, nextOffset: total, totalCharacters: total, hasMore: false
  }));
}

// The one row the next step's card is, closed: its headline on one line, nothing wrapping under it.
async function expectOneRow(card: Locator) {
  const row = card.locator(".vibe64-next-step__row");
  const height = (await card.boundingBox())!.height;
  expect(height, "the closed card is its one row").toBeLessThanOrEqual((await row.boundingBox())!.height + 12);
  expect(height, "one line high").toBeLessThanOrEqual(64);
  const headline = card.locator(".vibe64-next-step__headline");
  expect(await headline.evaluate(element => element.getClientRects().length === 1 && element.scrollHeight <= element.clientHeight + 1)).toBe(true);
  expect(await card.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
}

for (const width of [390, 1280]) {
  test(`@plan-review a built plan's next step is its Review and Deslop: one row with one Continue, which sends the plan's Continue, at ${width}px`, async ({ page }, info) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const { server, session } = await uiPassWorld(page, { width, preferences: { mode: "auto", ...SAVE_DEFAULTS } });
    try {
      await routePlan(page, session.sessionId, { step: "review" });
      await page.goto(`${server.url}${DEVELOPMENT_PATH}`);
      await expect(page.getByLabel("Message AI assistant")).toBeVisible();
      const card = page.getByTestId("vibe64-next-step");
      await expect(card.locator(".vibe64-next-step__headline")).toHaveText("Plan built: ready for Review and Deslop");
      const next = card.getByRole("button", { name: "Continue", exact: true });
      await expect(next).toBeEnabled();
      await expect(page.getByRole("button", { name: /^Continue\b/u })).toHaveCount(1);
      await expectOneRow(card);
      // More opens the rest, and closes it again.
      const more = card.getByRole("button", { name: "Show more", exact: true });
      await expect(card.getByText("Continue starts it.", { exact: true })).toBeHidden();
      await more.click();
      await expect(card.getByText("Continue starts it.", { exact: true })).toBeVisible();
      await card.getByRole("button", { name: "Show less", exact: true }).click();
      await expect(card.getByText("Continue starts it.", { exact: true })).toBeHidden();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`plan-review-next-step-${width}.png`), animations: "disabled" });
      await next.click();
      await expect.poll(() => server.state.messages.length).toBe(1);
      expect(server.state.messages[0]).toMatchObject({ message: "Continue the plan.", passAction: "continue" });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
      await server.close();
    }
  });

  // The owner's Passes list was "intollerable" (5 Dec 2026): a block of ticks and notes per pass. Now each pass is one
  // line with a tick; its description waits behind its info button; the selected passes run from the bar's Run.
  test(`@passes-menu Passes is one line per pass, with no pass after a plan, and Mark done for what a plan's review covered, at ${width}px`, async ({ page }, info) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const { server, session } = await uiPassWorld(page, { width, preferences: { mode: "auto", ...SAVE_DEFAULTS } });
    const passes = [...GENESIS_PASSES, GENESIS_UI_MASTERCLASS_PASS].map((pass) => ({ ...pass, lastRun: null, commitsSince: 3,
      snoozedUntil: "", dismissed: false }));
    let markDone: Record<string, boolean> = { review: true, deslop: true };
    const marked: unknown[] = [];
    // As the server reads it (projectPasses.js), with Genesis's Master pass order, which orders the list since 1dbcc6ba5.
    const read = () => ({ ok: true, sessionId: session.sessionId, unavailable: null, passes, master: { passes: GENESIS_MASTER_PASS.passes },
      markDone, recommendation: "quality-pass" });
    await routeApiEndpoint(page, `/vibe64/sessions/${session.sessionId}/passes`, route => fulfillJson(route, read()));
    // As the server does, Mark done answers with the passes read again.
    await routeApiEndpoint(page, `/vibe64/sessions/${session.sessionId}/passes/done`, async route => {
      marked.push(route.request().postDataJSON());
      markDone = { deslop: true };
      await fulfillJson(route, read());
    });
    try {
      await page.goto(`${server.url}${DEVELOPMENT_PATH}`);
      await expect(page.getByLabel("Message AI assistant")).toBeVisible();
      await page.getByRole("button", { name: "Passes", exact: true }).click();
      const list = page.getByRole("dialog", { name: "Passes" });
      const rows = list.locator(".vibe64-passes__row");
      await expect(rows).toHaveCount(passes.length);
      // One line each, with a tick to select it and no run on the line; nothing for a plan.
      for (const row of await rows.all()) {
        expect((await row.boundingBox())!.height, await row.innerText()).toBeLessThanOrEqual(56);
        expect(await row.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      }
      // The regular passes in the order they run, each with a tick; then One-off passes, each with its own Run and no tick.
      const regular = list.getByRole("list", { name: "Passes to run" });
      const oneOff = list.getByRole("list", { name: "One-off passes" });
      await expect(regular.locator(".vibe64-passes__name")).toHaveText(["Review", "Test pass", "Security pass", "Data pass",
        "Quality pass", "Speed pass", "User experience pass", "UI pass", "Deslop"]);
      await expect(oneOff.locator(".vibe64-passes__name")).toHaveText(["Visual identity", "UI masterclass pass"]);
      await expect(list.getByRole("checkbox")).toHaveCount(passes.length - 1);
      await expect(list.getByText(/After a plan|Deeply|\bDeep\b|Run several/u)).toHaveCount(0);
      await expect(regular.getByRole("button", { name: /^Run /u })).toHaveCount(0);
      await expect(oneOff.getByRole("button", { name: /^Run /u })).toHaveCount(2);
      // The suggestion heads the list, with Later and Dismiss.
      const suggestion = list.locator(".vibe64-passes__suggestion");
      await expect(suggestion).toContainText("Quality pass is due");
      await expect(suggestion.getByRole("button", { name: "Later", exact: true })).toBeVisible();
      await expect(suggestion.getByRole("button", { name: "Dismiss", exact: true })).toBeVisible();
      // A pass's description, and that it runs only when named, are behind its info button.
      const named = "Runs only when you ask for it by name, on its own: never with other passes.";
      await expect(list.getByText(named, { exact: true })).toHaveCount(0);
      await list.getByRole("button", { name: "About UI masterclass pass", exact: true }).click();
      await expect(list.getByText(named, { exact: true })).toBeVisible();
      await list.getByRole("button", { name: "About UI masterclass pass", exact: true }).click();
      await expect(list.getByText(named, { exact: true })).toHaveCount(0);
      // Passes are selected as emails are; the bar's tick selects them all, or clears what is selected.
      const bar = list.locator(".vibe64-passes__bar");
      await expect(bar).toContainText("Select passes to run");
      await list.getByText("Review", { exact: true }).click();
      await list.getByRole("checkbox", { name: "Select Data pass", exact: true }).check();
      await expect(bar).toContainText("2 selected");
      await expect(bar.getByRole("button", { name: "Run", exact: true })).toBeEnabled();
      // A one-off pass is never selected.
      await list.getByText("UI masterclass pass", { exact: true }).click();
      await expect(bar).toContainText("2 selected");
      await list.getByRole("checkbox", { name: "Select all passes", exact: true }).click();
      await expect(bar).toContainText("Select passes to run");
      await list.getByRole("checkbox", { name: "Select all passes", exact: true }).click();
      await expect(bar).toContainText(`${GENESIS_PASSES.filter(({ id }) => id !== "identity-pass").length} selected`);
      await list.getByRole("checkbox", { name: "Select all passes", exact: true }).click();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`passes-menu-${width}.png`), animations: "disabled" });
      // Mark done: only Review and Deslop, which the plan's review covered; it records Review and the list reads again.
      await expect(list.getByRole("button", { name: /^Mark .* done$/u })).toHaveCount(2);
      await list.getByRole("button", { name: "Mark Review done", exact: true }).click();
      await expect.poll(() => marked).toEqual([{ passIds: ["review"] }]);
      await expect(list.getByRole("button", { name: "Mark Review done", exact: true })).toHaveCount(0);
      await expect(list.getByRole("button", { name: "Mark Deslop done", exact: true })).toBeVisible();
      expect(server.state.messages).toHaveLength(0);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
      await server.close();
    }
  });
}

// 5 Dec 2026, the owner's phone: the next step's card took two thirds of the screen while a plan was stopped. "I had a
// ticket about having only one line and only read the rest if clicked." Running, waiting or stopped, it is one row.
for (const viewport of [{ width: 360, phone: true }, { width: 1280, phone: false }]) {
  test.describe(`one-line next step at ${viewport.width}px`, () => {
    test.use({ hasTouch: viewport.phone, isMobile: viewport.phone });
    for (const theme of ["light", "dark"] as const) {
      test(`@one-continue a plan item waiting for its AI account, stopped, or running is one row with one action, in ${theme}`, async ({ page }, info) => {
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.addInitScript((value) => window.localStorage.setItem("vibe64.appearance", JSON.stringify(value)), theme);
        const { server, session } = await uiPassWorld(page, { width: viewport.width, preferences: { mode: "senior", ...SAVE_DEFAULTS } });
        const release = Promise.withResolvers<void>();
        try {
          const title = "Threads report: a panel beside the chats with a tab per open app, resizable and remembered";
          await routePlan(page, session.sessionId, { step: "implementation", items: 6, built: 2, tested: 0, working: [], ready: [{ item: 3, title }], blocked: [], waiting: [] });
          // Waiting: item 3 stopped when Claude signed out, and Claude is signed in again.
          const waiting = { schemaVersion: 8, messageId: "plan-request", mode: "senior", resolvedMode: "senior", status: "waiting",
            delivery: "pending", stage: "implementation", workflow: true, planInvolved: true, input: { message: "Implement the plan." },
            followup: { messageId: "item-resume", message: "Continue the plan.", displayMessage: "Continue" },
            interruptions: [{ at: new Date(Date.now() - 20 * 60_000).toISOString(), cause: "account", awaitsAccount: "item-resume" }],
            error: "The AI account needs signing in again: Claude isn't connected." };
          session.metadata.assistant_routing_request = JSON.stringify(waiting);
          const sent: Record<string, unknown>[] = [];
          await routeApiEndpoint(page, `/vibe64/sessions/${session.sessionId}/agent-message`, async route => {
            sent.push(requestBodyWithoutOrigin(route.request()));
            await release.promise;
            await fulfillJson(route, { ok: true, delivered: true, messageId: waiting.messageId, sessionId: session.sessionId });
          });
          await page.goto(`${server.url}${DEVELOPMENT_PATH}`);
          await expect(page.getByLabel("Message AI assistant")).toBeVisible();
          const card = page.getByTestId("vibe64-next-step");
          await expect(card.locator(".vibe64-next-step__headline")).toHaveText(/^Stopped at \d\d:\d\d: 2 of 6 built, 0 tested · Threads report: /u);
          await expectOneRow(card);
          await expect(card.getByText("The AI account can be used again.", { exact: true })).toBeHidden();
          const continueButton = card.getByRole("button", { name: "Continue", exact: true });
          await expect(continueButton).toBeEnabled();
          await expect(page.getByRole("button", { name: /^Continue\b/u })).toHaveCount(1);
          await expect(card.locator(".v-btn--variant-flat")).toHaveCount(1);
          await expect(card.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
          // Every action is a 48dp target on a touch screen: JSKIT's own around each small button.
          if (viewport.phone) {
            for (const button of await card.getByRole("button").all()) expect((await touchTarget(button)).height).toBeGreaterThanOrEqual(48);
          }
          await card.getByRole("button", { name: "Show more", exact: true }).click();
          await expect(card.getByText("The AI account can be used again.", { exact: true })).toBeVisible();
          await card.screenshot({ path: info.outputPath(`one-line-waiting-open-${viewport.width}-${theme}.png`), animations: "disabled" });
          await card.getByRole("button", { name: "Show less", exact: true }).click();
          await page.screenshot({ path: info.outputPath(`one-line-waiting-${viewport.width}-${theme}.png`), animations: "disabled" });
          // Continue retries the waiting request, and keeps focus, labelled Continuing…, while it is sent.
          await continueButton.click();
          await expect.poll(() => sent.length).toBe(1);
          expect(sent[0]).toMatchObject({ messageId: "plan-request", reviewAction: "retry" });
          await expect(card.getByRole("button", { name: /Continuing…/u })).toBeFocused();
          release.resolve();

          // Stopped: the person's Stop of item 3, as the owner's card was when it filled the screen.
          const stopped = { ...waiting, delivery: "accepted", stopped: true, followup: null, interruptions: [], turnId: "turn-3",
            error: "Paused at your request." };
          session.metadata.assistant_routing_request = JSON.stringify(stopped);
          await page.reload();
          await expect(card.locator(".vibe64-next-step__headline")).toHaveText(/^Paused: 2 of 6 built, 0 tested · Threads report: /u);
          await expectOneRow(card);
          await expect(card.getByRole("button", { name: "Continue", exact: true })).toBeEnabled();
          await expect(card.getByText(/Continue carries it on/u)).toBeHidden();
          await card.getByRole("button", { name: "Show more", exact: true }).click();
          await expect(card.getByText(/Continue carries it on/u)).toBeVisible();
          await page.screenshot({ path: info.outputPath(`one-line-stopped-open-${viewport.width}-${theme}.png`), animations: "disabled" });
          await card.getByRole("button", { name: "Show less", exact: true }).click();
          await expectOneRow(card);
          await page.screenshot({ path: info.outputPath(`one-line-stopped-${viewport.width}-${theme}.png`), animations: "disabled" });

          // Running: item 3 being built, with its Stop on the row.
          session.metadata.assistant_routing_request = JSON.stringify({ ...waiting, status: "working", delivery: "accepted",
            followup: null, interruptions: [], error: "", turnId: "turn-3" });
          session.agentSession.turn = { ...session.agentSession.turn, active: true, id: "turn-3", state: "inProgress" };
          await page.reload();
          await expect(card.locator(".vibe64-next-step__headline")).toHaveText(/^Plan: 2 of 6 built, 0 tested · working on: Threads report/u);
          await expectOneRow(card);
          await expect(card.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
          await page.screenshot({ path: info.outputPath(`one-line-running-${viewport.width}-${theme}.png`), animations: "disabled" });
          expect(errors).toEqual([]);
        } finally {
          release.resolve();
          await page.close();
          await server.close();
        }
      });
    }
  });
}

for (const width of [390, 1280]) {
  test(`@ui-pass starts a UI pass from chat, shows its reply and automatic notice, and keeps a refused one unsent at ${width}px`, async ({ page }, info) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const { server, senior } = await uiPassWorld(page, { width,
      preferences: { mode: "junior", ...SAVE_DEFAULTS } });
    try {
      // An explicit UI pass's turn, attributed to Senior's UI pass.
      server.state.conversationLog = [{
        turnId: "000001", user: { role: "user", text: "UI pass: the bookings pages" },
        assistant: { role: "assistant", text: "Aligned the bookings list spacing and checked it at 390 and 1280 px." },
        metadata: { assistantSelection: senior, assistantRouting: { requestedMode: "junior", resolvedMode: "ui_pass" } }
      }];
      await page.goto(`${server.url}${DEVELOPMENT_PATH}`);
      const chat = sessionChat(page);
      const composer = page.getByLabel("Message AI assistant");
      await expect(composer).toBeVisible();
      await expect(page.locator(".assistant-transcript__assistant-header")
        .getByText("Senior UI pass · Codex (gpt-6-astra xhigh)", { exact: true })).toBeVisible();
      await expect(chat.getByText("Aligned the bookings list spacing and checked it at 390 and 1280 px.", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: /^Chat mode:/ })).toHaveAttribute("aria-label", /Automatic save on$/);

      // Starting one is typing it: the words go to routing as typed, which picks the task and its scope.
      await composer.fill("UI pass: the settings screens");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      await expect.poll(() => server.state.messages.length).toBe(1);
      expect(server.state.messages[0]).toMatchObject({ message: "UI pass: the settings screens", displayMessage: "UI pass: the settings screens" });
      await expect(composer).toHaveValue("");

      // A turn that started meanwhile: routing refuses the UI pass before it is sent.
      const working = "UI pass uses the Senior model in its own turn. Finish or stop the current turn, then send UI pass again.";
      server.state.deliver = message => { throw notSentRefusal(working, "vibe64_assistant_routing_ui_pass_turn_active", message.messageId); };
      await composer.fill("UI pass");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      await expect.poll(() => server.state.messages.length).toBe(2);
      expect(server.state.messages[1]).toMatchObject({ message: "UI pass" });
      await expect(chat.getByText(working, { exact: false })).toBeVisible();
      await expect(chat.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
      await expect(chat.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`ui-pass-refused-${width}.png`), animations: "disabled" });
      await chat.getByRole("button", { name: "Edit", exact: true }).click();
      await expect(composer).toHaveValue("UI pass");
      await expect(chat.getByText(working, { exact: false })).toHaveCount(0);
      expect(server.state.messages).toHaveLength(2);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
      await server.close();
    }
  });

  test(`@ui-pass a goal pauses the settings and routing refuses a UI pass until it ends at ${width}px`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const { server } = await uiPassWorld(page, { width,
      preferences: { mode: "senior", ...SAVE_DEFAULTS } });
    try {
      const goal = { id: "goal-bookings", status: "active", objective: "Finish the bookings pages", createdAt: "1970-01-01T00:00:20.000Z", timeUsedSeconds: 30 };
      server.state.goal = { status: "available", goal, target: { segmentId: "codex:thread-ui-pass-goal", capabilities: {
        goals: true, goalBudgets: true, goalCommands: Object.fromEntries(["set", "pause", "resume", "cancel"]
          .map(action => [action, { delivery: "control", interruptsTurn: false }]))
      } } };
      await page.goto(`${server.url}${DEVELOPMENT_PATH}`);
      const chat = sessionChat(page);
      const composer = page.getByLabel("Message AI assistant");
      await expect(composer).toBeVisible();
      const trigger = page.getByRole("button", { name: /^Chat mode:/ });
      // The saved choices stay, but nothing runs automatically during the goal, and they can't change until it ends.
      await expect(trigger).not.toHaveAttribute("aria-label", /Automatic save on/);
      await trigger.click();
      const autoSave = page.getByRole("checkbox", { name: "Automatically save changes", exact: true });
      await expect(autoSave).toBeChecked();
      await expect(autoSave).toBeDisabled();
      await expect(page.getByText("Auto and Chat settings apply after the current goal finishes.", { exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await page.getByRole("button", { name: "Passes", exact: true }).click();
      const list = page.getByRole("dialog", { name: "Passes" });
      // No pass runs after a plan: Passes has nothing to tick for it.
      await expect(list.getByRole("checkbox", { name: "Select UI pass", exact: true })).toBeVisible();
      await expect(list.getByText(/After a plan/u)).toHaveCount(0);
      await page.getByRole("button", { name: "Close passes", exact: true }).click();

      const refusal = "UI pass can't start during the current goal. Choose Continue above the message box to finish it, or Cancel goal to end it, then send UI pass again.";
      server.state.deliver = message => { throw notSentRefusal(refusal, "vibe64_assistant_goal_ui_pass_blocked", message.messageId); };
      await composer.fill("UI pass: the whole app");
      await page.getByRole("button", { name: "Send message", exact: true }).click();
      await expect.poll(() => server.state.messages.length).toBe(1);
      expect(server.state.messages[0]).toMatchObject({ message: "UI pass: the whole app" });
      await expect(chat.getByText(refusal, { exact: false })).toBeVisible();
      await chat.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(chat.getByText(refusal, { exact: false })).toHaveCount(0);
      await expect(chat.getByText("UI pass: the whole app", { exact: true })).toHaveCount(0);
      expect(server.state.messages).toHaveLength(1);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
      await server.close();
    }
  });
}

for (const width of [390, 820, 1280]) {
  test(`@chat-return reload keeps Main selected and returning shows latest messages at ${width}px`, async ({ page }, info) => {
    // Main and temporary history come from the conversation owner, serving the page's session.
    const server = await assistantStatusServer({ session: directSession(), temporaryEngineId: "codex" });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    try {
      await page.setViewportSize({ width, height: 900 });
      server.state.conversationLog = Array.from({ length: 24 }, (_, index) => scrollTestTurn(index + 1));
      await server.temporary!.seed([{ conversationId: "saved-question", title: "Check the schema",
        draft: "Keep this unsent question", agentSettings: {} }]);
      await mockDirectChat(page);
      // A request the person cancelled before it was sent.
      const routingRequest = { schemaVersion: 8, messageId: "old-request", mode: "senior", resolvedMode: "senior",
        status: "waiting", delivery: "failed", stopped: true, stage: null, workflow: false,
        input: { message: "Earlier request", displayMessage: "Earlier request" },
        error: "This Codex conversation is stored in a separate provider home. Renew the session to use the models chosen in Models." };
      await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}`, route => fulfillJson(route, {
        ok: true, ...directSession(), metadata: {
          assistant_routing: JSON.stringify({ mode: "senior", ...SAVE_DEFAULTS }),
          assistant_routing_request: JSON.stringify(routingRequest)
        }
      }));
      const routingError = routingRequest.error;
      server.state.cancelMessage = () => {
        // Routing records the cancel and stops the unsent request without its
        // error; unlike Stop, Cancel never returns the message to the draft.
        Object.assign(routingRequest, { stopped: true, cancelled: true, error: undefined });
        server.sessionChanged("assistant-routing-changed", { assistantRoutingRequest: routingRequest });
      };
      let restorations = 0;
      await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/temporary-conversations`, async route => {
        expect(route.request().method()).toBe("GET");
        restorations++;
        // Past mockDirectChat's session routes, to the fixture's conversation owner.
        await route.continue();
      });
      await page.goto(`${server.url}${DEVELOPMENT_PATH}`);
      const workspace = page.getByRole("region", { name: "Temporary AI workspace" });
      const body = page.locator(".studio-autopilot__conversation .assistant-transcript__body");
      await expect.poll(() => restorations).toBe(1);
      await expect(workspace).toBeHidden();
      await expect(body).toBeVisible();
      await expect(page.getByText("Request cancelled", { exact: true })).toHaveCount(0);
      await expect(page.getByText(routingError, { exact: true })).toHaveCount(0);
      await expect.poll(() => conversationDistanceFromBottom(body)).toBeLessThanOrEqual(2);

      await detachConversation(body, 700, width === 390 ? "touch" : "wheel");
      await expect.poll(() => conversationDistanceFromBottom(body)).toBeGreaterThan(600);
      await openTemporaryAiWorkspace(page);
      await expect(workspace).toBeVisible();
      await expect(workspace.getByLabel("Message temporary AI")).toHaveValue("Keep this unsent question");
      await workspace.getByRole("button", { name: "Main chat", exact: true }).click();
      await expect(workspace).toBeHidden();
      await expect.poll(() => conversationDistanceFromBottom(body)).toBeLessThanOrEqual(2);
      await expect(page.getByText("Request cancelled", { exact: true })).toHaveCount(0);

      await page.reload();
      await expect.poll(() => restorations).toBe(2);
      await expect(workspace).toBeHidden();
      await expect.poll(() => conversationDistanceFromBottom(body)).toBeLessThanOrEqual(2);
      await openTemporaryAiWorkspace(page);
      await page.reload();
      await expect.poll(() => restorations).toBe(3);
      await expect(workspace).toBeHidden();
      await expect.poll(() => conversationDistanceFromBottom(body)).toBeLessThanOrEqual(2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`main-chat-${width}.png`) });
      await openTemporaryAiWorkspace(page);
      await expect(workspace.getByLabel("Message temporary AI")).toHaveValue("Keep this unsent question");
      await workspace.getByRole("button", { name: "Main chat", exact: true }).click();
      // The same request is now unsent and waiting for the person; the server says so.
      routingRequest.stopped = false;
      server.sessionChanged("assistant-routing-changed", { assistantRoutingRequest: routingRequest });
      await expect(page.locator('.v-alert[role="status"]').filter({ hasText: "Request not sent" })).toHaveCount(0);
      await expect(body.getByText(routingError, { exact: false })).toBeVisible();
      await body.getByRole("button", { name: "Cancel", exact: true }).click();
      // Cancel is the server's: one delivery cancel for this message.
      await expect.poll(() => server.state.cancelledMessages).toEqual([routingRequest.messageId]);
      await expect(page.getByText("Request not sent", { exact: true })).toHaveCount(0);
      await expect(page.getByText("Request cancelled", { exact: true })).toHaveCount(0);
      await expect(page.getByText(routingError, { exact: true })).toHaveCount(0);
      await expect(page.getByLabel("Message AI assistant")).toBeEnabled();
      expect(errors).toEqual([]);
    } finally {
      await page.close();
      await server.close();
    }
  });
}

for (const width of [390, 820, 1280]) {
  test(`@connection-routing Codex login offers optional model changes at ${width}px`, async ({ page }, info) => {
    const server = await assistantStatusServer();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    try {
      await page.setViewportSize({ width, height: 900 });
      await mockDirectChat(page);
      // Nothing is connected: AI Accounts opens on the provider cards. The
      // first AI (a DeepSeek key, inside Claude Code) is connected from its
      // card; the Codex login is then added from Advanced, where Codex's own
      // sign-in is offered as OpenAI and connecting it proposes optional changes.
      const accounts = [{ id: "claude", label: "Claude", connected: false, status: "missing" },
        { id: "codex", label: "Codex", connected: false, status: "missing" }];
      const codex = accounts[1];
      const providers: any[] = [];
      await routeApiEndpoint(page, "/vibe64/accounts", route => fulfillJson(route, { ok: true, ready: true, accounts }));
      const deepseek = modelSelection("claude", "deepseek", "deepseek-flash");
      const astra = modelSelection("codex", "openai", "gpt-6-astra");
      const owner: Record<string, any> = {};
      const patches: any[] = [];
      await routeApiEndpoint(page, "/vibe64/accounts/codex-providers", route => {
        if (route.request().method() === "PATCH") {
          expect(route.request().postDataJSON()).toMatchObject({ modelProviderId: "deepseek", engineId: "claude", apiKey: "fixture-key" });
          providers.push({ id: "deepseek", status: "connected", connected: false, claudeReady: true, configuredEngines: ["claude"],
            engineStates: { claude: { status: "connected" }, codex: { status: "not_connected" } } });
          // The first connection fills the owner's unset main roles with its recommendations.
          Object.assign(owner, { senior: deepseek, junior: deepseek, router: deepseek, quickHelper: deepseek });
        }
        return fulfillJson(route, { ok: true, providers, routing: { ok: true } });
      });
      await routeApiEndpoint(page, "/vibe64/accounts/ai-connections", route => fulfillJson(route, { ok: true, connections: [], providers: [] }));
      await routeApiEndpoint(page, "/vibe64/accounts/auth", route => {
        expect(route.request().postDataJSON()).toMatchObject({ accountId: "codex", mode: "device" });
        Object.assign(codex, { connected: true, status: "connected" });
        return fulfillJson(route, { ok: true, id: "fixture-login", status: "connected", account: codex });
      });
      const routing = (roles: Record<string, any> = owner) => {
        const choices = [...(providers.length ? [{ ...deepseek, label: "DeepSeek Flash", providerLabel: "DeepSeek", accessLabel: "Workspace use" }] : []),
          ...(codex.connected ? [{ ...astra, label: "GPT-6 Astra", providerLabel: "Codex (OpenAI)", accessLabel: "Personal use" }] : [])]
          .map(choice => ({ ...choice, engineLabel: choice.engineId === "codex" ? "Codex" : "Claude Code", available: true, variants: [{ id: "high", label: "High" }] }));
        const recommendation = (role: string) => codex.connected && role === "senior" ? astra : providers.length ? deepseek : null;
        const state = (role: string) => {
          const value = roles[role] ?? null;
          return { configured: Object.hasOwn(roles, role), value, effective: value || recommendation(role), recommendation: recommendation(role), choices };
        };
        return { ok: true, revision: 1 + patches.length, canConfigure: true, team: { available: false },
          engines: [{ engineId: "claude", label: "Claude Code", connected: providers.length > 0 }, { engineId: "codex", label: "Codex", connected: codex.connected }],
          setups: ownerSetups(state), viewer: { senior: { available: Boolean(roles.senior || recommendation("senior")) } } };
      };
      await routeApiEndpoint(page, "/vibe64/accounts/model-routing", route => {
        if (route.request().method() === "PATCH") {
          const body = route.request().postDataJSON();
          patches.push(body);
          Object.assign(owner, body.owner);
        }
        return fulfillJson(route, routing());
      });
      await routeApiEndpoint(page, "/vibe64/accounts/model-routing/preview", route => fulfillJson(route,
        routing({ ...owner, ...route.request().postDataJSON().owner })));
      await page.goto(`${server.url}${DEVELOPMENT_PATH}`);
      await openAiAccounts(page);
      await expect(page.getByRole("heading", { name: "Pick the AI behind Vibe64", exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Add a connection", exact: true })).toHaveCount(0);
      const deepseekCard = page.getByRole("article", { name: "DeepSeek", exact: true });
      if (width === 390) await deepseekCard.locator(".aio-card__head").click();
      await deepseekCard.getByRole("button", { name: "Already have a key? Connect", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Connect DeepSeek", exact: true })).toBeVisible();
      await page.getByLabel("API key", { exact: true }).fill("fixture-key");
      await page.getByRole("button", { name: "Check and connect", exact: true }).click();
      await page.getByRole("button", { name: "Done", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Your AI setup", exact: true })).toBeVisible();
      await page.getByRole("button", { name: /^Advanced/ }).click();
      await page.getByRole("button", { name: "Add a connection", exact: true }).click();
      await page.getByRole("button", { name: "Choose Codex", exact: true }).click();
      await page.getByText("OpenAI", { exact: true }).click();
      await page.getByRole("button", { name: "Login with ChatGPT", exact: true }).click();
      const form = page.locator(".vibe64-codex-setup__body").getByRole("region", { name: "Models", exact: true });
      await expect(form.getByText("Codex login connected", { exact: true })).toBeVisible();
      await expect(form.getByText("Your connection is ready. Model changes are optional.", { exact: true })).toBeVisible();
      await expect(form.getByText(/Current: Claude Code \(deepseek-flash high\)/)).toBeVisible();
      await expect(form.getByText(/Suggested: Codex \(gpt-6-astra high\) · Personal use/)).toBeVisible();
      await expect(form.getByRole("button", { name: "Apply 1 change", exact: true })).toBeEnabled();
      await page.screenshot({ path: info.outputPath(`connection-${width}.png`), animations: "disabled" });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (width === 1280) {
        await form.getByRole("button", { name: "Configure AI setup", exact: true }).click();
        await expect(form.getByRole("heading", { name: "Main chat", exact: true })).toBeVisible();
        await form.getByRole("button", { name: "Cancel", exact: true }).click();
      } else if (width === 820) {
        await form.getByRole("button", { name: "Apply 1 change", exact: true }).click();
        await expect.poll(() => patches.length).toBe(1);
        expect(patches[0].owner.senior.modelId).toBe("gpt-6-astra");
        expect(patches[0].owner).not.toHaveProperty("junior");
        expect(patches[0]).not.toHaveProperty("nonOwner");
      } else await form.getByRole("button", { name: "Keep current models", exact: true }).click();
      await expect(form).toBeHidden();
      expect(codex.connected).toBe(true);
      if (width !== 820) expect(patches).toEqual([]);
      expect(errors).toEqual([]);
    } finally {
      await page.close();
      await server.close();
    }
  });
}


for (const width of [390, 820, 1280]) {
  test(`@connection-routing DeepSeek keeps Codex suggestions with all orchestrators connected at ${width}px`, async ({ page }, info) => {
    const server = await assistantStatusServer();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    try {
      await page.setViewportSize({ width, height: 900 });
      await mockDirectChat(page);
      await routeApiEndpoint(page, "/vibe64/accounts", route => fulfillJson(route, { ok: true, ready: true, accounts: [
        { id: "codex", label: "Codex", connected: true, status: "connected" },
        { id: "claude", label: "Claude", connected: true, status: "connected" }
      ] }));
      const providers: any[] = [];
      await routeApiEndpoint(page, "/vibe64/accounts/codex-providers", route => {
        if (route.request().method() === "PATCH") {
          expect(route.request().postDataJSON()).toMatchObject({ modelProviderId: "deepseek", engineId: "codex", apiKey: "fixture-key" });
          providers.push({ id: "deepseek", status: "connected", connected: true, claudeReady: true });
        }
        return fulfillJson(route, { ok: true, providers, routing: { ok: true } });
      });
      await routeApiEndpoint(page, "/vibe64/accounts/ai-connections", route => fulfillJson(route, { ok: true, providers: [], connections: [
        { id: "opencode", label: "OpenCode Zen", connected: true, builtIn: true, removable: false }
      ] }));
      const senior = modelSelection("codex", "openai", "gpt-6-astra", "explicit");
      const deepseek = modelSelection("codex", "deepseek", "deepseek-flash");
      const owner: Record<string, any> = { senior, junior: senior };
      const patches: any[] = [];
      const reads: string[] = [];
      // Every orchestrator is connected, yet DeepSeek's suggestions stay in Codex, where it was connected.
      const routing = (roles: Record<string, any> = owner) => {
        const choices = [{ ...senior, label: "GPT-6 Astra", providerLabel: "Codex (OpenAI)", accessLabel: "Personal use" },
          ...(providers.length ? [{ ...deepseek, label: "DeepSeek Flash", providerLabel: "DeepSeek", accessLabel: "Workspace use" }] : [])]
          .map(choice => ({ ...choice, engineLabel: "Codex", available: true, variants: [{ id: "high", label: "High" }] }));
        const recommendation = (role: string) => ["colleague", "fix", "explain"].includes(role) ? null
          : role === "senior" || !providers.length ? senior : deepseek;
        const state = (role: string) => ({ configured: Object.hasOwn(roles, role), value: roles[role] ?? null,
          effective: roles[role] || recommendation(role), recommendation: recommendation(role), choices });
        return { ok: true, revision: 1 + patches.length, canConfigure: true, team: { available: false },
          engines: ["codex", "claude", "opencode"].map(engineId => ({ engineId, connected: true })),
          setups: ownerSetups(state), viewer: { senior: { available: true } } };
      };
      await routeApiEndpoint(page, "/vibe64/accounts/model-routing", route => {
        if (route.request().method() === "PATCH") {
          const body = route.request().postDataJSON();
          patches.push(body);
          Object.assign(owner, body.owner);
        } else reads.push(route.request().url());
        return fulfillJson(route, routing());
      });
      await routeApiEndpoint(page, "/vibe64/accounts/model-routing/preview", route => fulfillJson(route,
        routing({ ...owner, ...route.request().postDataJSON().owner })));
      await page.goto(`${server.url}${DEVELOPMENT_PATH}`);
      await openAiAccounts(page);
      await expect(page.getByRole("heading", { name: "Your AI setup", exact: true })).toBeVisible();
      await page.getByRole("button", { name: /^Advanced/ }).click();
      await page.getByRole("button", { name: "Add a connection", exact: true }).click();
      await page.getByRole("button", { name: "Choose Codex", exact: true }).click();
      await page.getByRole("dialog").filter({ hasText: "Choose a provider" }).getByText("DeepSeek", { exact: true }).click();
      await page.getByLabel("API key", { exact: true }).fill("fixture-key");
      await page.getByRole("button", { name: "Check and connect", exact: true }).click();
      const form = page.locator(".vibe64-codex-setup__body").getByRole("region", { name: "Models", exact: true });
      await expect(form.getByText("DeepSeek connected", { exact: true })).toBeVisible();
      await expect(form.getByText(/Suggested: Codex \(deepseek-flash high\) · Workspace use/)).toHaveCount(3);
      await expect(form.getByText("You chose the current model. Select this change to replace it.", { exact: true })).toHaveCount(1);
      await expect(form.getByText(/Claude Code|OpenCode/)).toHaveCount(0);
      await expect(form.getByRole("button", { name: "Apply 2 changes", exact: true })).toBeEnabled();
      await page.screenshot({ path: info.outputPath(`deepseek-codex-${width}.png`), animations: "disabled" });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (width === 1280) {
        await form.getByRole("button", { name: "Configure AI setup", exact: true }).click();
        await expect(form.getByRole("group", { name: "Router", exact: true })).toContainText(/DeepSeek Flash · \S* ?runs in Codex/);
        await form.getByRole("button", { name: "Cancel", exact: true }).click();
      } else if (width === 820) {
        await form.getByRole("button", { name: "Apply 2 changes", exact: true }).click();
        await expect.poll(() => patches.length).toBe(1);
        expect(patches[0].owner.router).toMatchObject({ engineId: "codex", modelProviderId: "deepseek", modelId: "deepseek-flash" });
        expect(patches[0].owner.quickHelper).toMatchObject({ engineId: "codex", modelProviderId: "deepseek", modelId: "deepseek-flash" });
        expect(patches[0].owner).not.toHaveProperty("junior");
        expect(patches[0].owner).not.toHaveProperty("senior");
      } else await form.getByRole("button", { name: "Keep current models", exact: true }).click();
      await expect(form).toBeHidden();
      expect(reads.length).toBeGreaterThan(0);
      if (width !== 820) expect(patches).toEqual([]);
      expect(providers[0]).toMatchObject({ connected: true, claudeReady: true });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
      await server.close();
    }
  });
}

test("@helper-hydration delayed history opens at the failed request and reports its error once", async ({ page }, info) => {
  // History comes from the conversation owner, serving the page's session.
  const server = await assistantStatusServer({ session: directSession() });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  let releaseHistory: () => void = () => {};
  let historyReady = new Promise<void>(resolve => { releaseHistory = resolve; });
  const reads = () => server.state.conversationReads.length;
  try {
    await page.setViewportSize({ width: 390, height: 900 });
    server.state.conversationLog = Array.from({ length: 24 }, (_, index) => scrollTestTurn(index + 1));
    server.state.beforeConversationRead = () => historyReady;
    await mockDirectChat(page);
    const request = { schemaVersion: 8, messageId: "failed-send", mode: "auto", status: "waiting", delivery: "failed",
      stage: null, workflow: false, input: { message: "Keep this unsent request", displayMessage: "Keep this unsent request" },
      error: "The routing connection needs attention." };
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}`, route => fulfillJson(route, {
      ok: true, ...directSession(), metadata: {
        assistant_routing: JSON.stringify({ mode: "auto", ...SAVE_DEFAULTS }),
        assistant_routing_request: JSON.stringify(request)
      }
    }));
    await page.goto(`${server.url}${DEVELOPMENT_PATH}`);
    const body = page.locator(".studio-autopilot__conversation .assistant-transcript__body");
    for (let load = 1; load <= 2; load++) {
      await expect.poll(reads).toBeGreaterThanOrEqual(load);
      await expect(page.getByText("Keep this unsent request", { exact: true })).toHaveCount(0);
      releaseHistory();
      await expect(body.getByText("Keep this unsent request", { exact: true })).toBeVisible();
      await expect.poll(() => conversationDistanceFromBottom(body)).toBeLessThanOrEqual(2);
      await expect(page.getByText(request.error, { exact: false })).toHaveCount(1);
      await expect(page.locator('.v-alert[role="status"]').filter({ hasText: request.error })).toHaveCount(0);
      await expect(body.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
      if (load === 1) {
        historyReady = new Promise<void>(resolve => { releaseHistory = resolve; });
        await page.reload();
      }
    }
    expect(errors).toEqual([]);
    await page.screenshot({ path: info.outputPath("restored-failed-request.png") });
  } finally {
    releaseHistory();
    await page.close();
    await server.close();
  }
});

for (const width of [390, 820, 1280]) {
  hintTest(`@custom-ai select orchestrator, model and thinking; recover and close at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await mockDirectChat(page);
    const catalog = structuredClone(ASSISTANT_CATALOG);
    catalog.engines.push({ ...structuredClone(catalog.engines[0]), engineId: "opencode", label: "OpenCode", transportId: "opencode_server",
      agents: [{ id: "build", label: "Build", mode: "primary" }],
      defaults: { agentId: "build", modelProviderId: "zai", modelId: "glm-5.3-flash", variantId: "high" },
      modelProviders: [{ id: "zai", label: "Z.AI", connected: true, connectionStatus: "connected", models: [
        { id: "glm-5.3-flash", label: "GLM-5.3 Flash", status: "available", variants: [{ id: "high", label: "High" }] }
      ] }]
    });
    const saved = { ...catalog.engines[0].defaults, engineId: "codex", catalogRevision: catalog.engines[0].revision };
    const session = { ...directSession(), assistantSelection: saved, metadata: {
      assistant_routing: JSON.stringify({ mode: "auto", ...SAVE_DEFAULTS })
    } };
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    let patches = 0;
    const catalogReads: string[] = [];
    await routeApiEndpoint(page, "/vibe64/assistants/capabilities", route => {
      const engineId = new URL(route.request().url()).searchParams.get("engineId");
      if (engineId) catalogReads.push(engineId);
      return fulfillJson(route, { ok: true, engines: catalog.engines.filter(engine => !engineId || engine.engineId === engineId) });
    });
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}`, route => fulfillJson(route, { ok: true, ...session }));
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/assistant-access`, route => fulfillJson(route, {
      ok: true, available: true, canUse: true, currentMode: JSON.parse(session.metadata.assistant_routing).mode,
      purposes: { auto: { available: false, message: "Auto needs a Router model." }, custom: { available: true, effectiveSelection: session.assistantSelection } }
    }));
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/assistant-selection`, async route => {
      patches++;
      if (patches === 1) return fulfillJson(route, { ok: false, error: "Connection changed. Please retry." });
      session.assistantSelection = route.request().postDataJSON().assistantSelection;
      session.metadata.assistant_routing = JSON.stringify({ mode: "custom", ...SAVE_DEFAULTS, override: session.assistantSelection });
      return fulfillJson(route, { ok: true, ...session });
    });
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
    const mode = page.getByRole("button", { name: /^Chat mode/ });
    await mode.click(); await page.getByRole("button", { name: /^Custom/ }).click();
    const dialog = page.getByRole("dialog", { name: "Custom AI", exact: true });
    await expect(dialog.getByRole("combobox", { name: "Orchestrator", exact: true })).toBeVisible();
    await dialog.getByRole("combobox", { name: "Model", exact: true }).click();
    await openMenu(page).getByRole("option", { name: /GPT-5.5/ }).click();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).not.toBeVisible(); expect(patches).toBe(0);
    await mode.click(); await page.getByRole("button", { name: /^Custom/ }).click();
    await dialog.getByRole("combobox", { name: "Orchestrator", exact: true }).press("ArrowDown");
    await openMenu(page).getByRole("option", { name: "OpenCode", exact: true }).click();
    await dialog.getByRole("combobox", { name: "Model", exact: true }).click();
    await openMenu(page).getByRole("option", { name: /GLM-5.3 Flash/ }).click();
    await dialog.getByRole("combobox", { name: "Thinking", exact: true }).press("ArrowDown");
    await openMenu(page).getByRole("option", { name: "High", exact: true }).click();
    await expect(dialog.getByRole("combobox", { name: "Thinking", exact: true })).toHaveValue("High");
    await page.screenshot({ path: info.outputPath(`custom-${width}.png`), animations: "disabled" });
    const box = await dialog.boundingBox(); expect(box!.x).toBeGreaterThanOrEqual(0); expect(box!.x + box!.width).toBeLessThanOrEqual(width);
    // Opening, reopening and switching tools read each tool's model list once.
    expect(catalogReads.sort()).toEqual(["codex", "opencode"]);
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(dialog.getByText("Connection changed. Please retry.", { exact: true })).toBeVisible();
    // A refused save reloads the selected tool's choices so a retry is current.
    await expect.poll(() => catalogReads.length).toBe(3);
    await dialog.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect(mode).toHaveAttribute("aria-label", /Custom.*OpenCode \(glm-5.3-flash high\)/);
    expect(session.assistantSelection).toMatchObject({ engineId: "opencode", modelProviderId: "zai", modelId: "glm-5.3-flash", variantId: "high" });
    expect(catalogReads.sort()).toEqual(["codex", "opencode", "opencode"]);
    expect(errors).toEqual([]);
  });
}

for (const width of [390, 820, 1280]) {
  hintTest(`@reasoning-activity shows dots only during native reasoning at ${width}px`, async ({ page, hintRealtime }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    // The dots' animation is the subject, and reduced motion, which the browser tests ask for, stops it.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const agentTurn = { active: true, id: "reasoning-turn", state: "active", phase: "reasoning" };
    hintRealtime.state.conversationLog = [scrollTestTurn(1)];
    await mockDirectChat(page, { agentTurn });
    await routeApiEndpoint(page, `/vibe64/sessions/${SESSION_ID}/agent-session`, route => fulfillJson(route, {
      ok: true, ...directSession({ agentTurn }).agentSession
    }));
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
    const indicator = page.locator(".studio-autopilot__reasoning-dots");
    await expect(indicator).toBeVisible();
    const resourceNotice = page.getByRole("button", { name: "Dismiss resource notification" });
    if (await resourceNotice.isVisible()) await resourceNotice.click();
    // The first dot stays; the second and third each fade in turn with an animation of their own.
    expect(await indicator.locator(".studio-autopilot__reasoning-dot").evaluateAll(dots =>
      dots.map(dot => getComputedStyle(dot).animationName))).toEqual([
      "none", expect.stringMatching(/^reasoning-dot(?!-last)/), expect.stringMatching(/^reasoning-dot-last/)
    ]);
    await expect(indicator.locator("..")).toHaveText("Assistant is working...");
    await expect(page.locator(".conversation-reasoning")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`reasoning-${width}.png`) });
    // The conversation owner reports each change of the native turn.
    hintRealtime.state.session.agentSession.turn = { ...agentTurn, phase: "" };
    hintRealtime.publishTurn();
    await expect(indicator).toHaveCount(0);
    hintRealtime.state.session.agentSession.turn = { ...agentTurn, active: false };
    hintRealtime.publishTurn();
    await expect(indicator).toHaveCount(0);
  });
}

for (const width of [390, 1280]) {
  test(`@plan-review-archive review explanations stay in chat and archive links open native History at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const explanation = "The implementation is ready for its final Senior review.";
    const routingRequest = { messageId: "plan-request", status: "reviewing", resolvedMode: "junior", mode: "auto", review: true,
      assignments: {}, input: { message: "Finish the agreed plan." }, outcome: { decision: "review", reason: "ready", explanation, nextStep: "", progress: true } };
    const turns: Record<string, unknown>[] = [{ turnId: "000001", user: { role: "user", messageId: "plan-request", text: "Finish the agreed plan." },
      assistant: { role: "assistant", text: "Implementation is ready. I will review it now." } }];
    const server = await assistantStatusServer();
    try {
      const session = server.state.session;
      session.agentSession.turn.active = false;
      session.metadata.assistant_routing_request = JSON.stringify(routingRequest);
      server.state.conversationLog = turns;
      const archiveId = "b".repeat(64);
      await routeApiEndpoint(page, `/vibe64/sessions/${session.sessionId}/work-plan`, route => fulfillJson(route, {
        available: false, current: null, history: [{ id: archiveId, title: "Validated plan", status: "completed", built: 1, checked: 1, total: 1,
          archivedAt: "2026-10-09T00:00:00Z" }]
      }));
      await page.goto(`${server.url}${DEVELOPMENT_PATH}`);
      const composer = page.getByLabel("Message AI assistant");
      await expect(composer).toBeVisible();
      await expect(page.locator(".assistant-transcript__system").filter({ hasText: explanation })).toHaveCount(1);
      await expect(page.locator(".studio-autopilot__composer .v-alert")).toHaveCount(0);
      routingRequest.status = "done";
      session.metadata.assistant_routing_request = JSON.stringify({ ...routingRequest, reviewStatus: "completed" });
      turns.push({ turnId: "000002", system: { role: "system", messageId: "assistant-plan-archived:final-review",
        text: "Completed plan archived: Validated plan.\n\n[View plan history](#vibe64-plan-history)" } });
      await page.reload();
      const historyLink = page.getByRole("link", { name: "View plan history", exact: true });
      await expect(historyLink).toBeVisible();
      await composer.fill("Keep this next request.");
      await historyLink.click();
      const dialog = page.getByRole("dialog", { name: "Plan and history", exact: true });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("tab", { name: "History", exact: true })).toHaveAttribute("aria-selected", "true");
      await expect(dialog.getByText("Validated plan", { exact: true })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`plan-history-${width}.png`) });
      await dialog.getByRole("button", { name: "Close plan", exact: true }).click();
      await expect(composer).toHaveValue("Keep this next request.");
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      expect(server.state.messages).toEqual([]);
    } finally {
      await page.close();
      await server.close();
    }
  });
}

for (const width of [390, 1280]) {
  test(`@plan-freshness a plan behind its work never looks current, and an earlier release's plan check note shows as Vibe64's own at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    const note = "4 files of the session's source changed in this turn, but the plan's checklist marks and Progress did not. " +
      "Vibe64 asked the AI to bring the plan up to date.";
    const server = await assistantStatusServer();
    try {
      const session = server.state.session;
      session.agentSession.turn.active = false;
      server.state.conversationLog = [
        { turnId: "000001", user: { role: "user", messageId: "request-1", text: "Build the contact threads." },
          assistant: { role: "assistant", text: "The thread store is built." } },
        // An earlier release's plan check: Vibe64's note in the chat, never the person's words.
        { turnId: "000002", metadata: { vibe64Note: true, actorId: "app", actorDisplayName: "Vibe64" },
          user: { role: "user", messageId: "plan-check-1", text: note }, assistant: { role: "assistant", text: "Nothing to tick yet." } }
      ];
      const text = "Status: active\n# Contact threads\n\n- [ ] Store contact threads\n- [ ] List a contact's threads\n" +
        "- [ ] Reply in a thread\n- [ ] Move old messages into threads\n";
      const progressText = "# Progress\n\nImplementation has not started.\n";
      const current = { title: "Contact threads", status: "active", revision: "c".repeat(64), progressRevision: "d".repeat(64),
        step: { step: "implementation", items: 4, built: 0, tested: 0, working: [], ready: [{ item: 1, title: "Store contact threads" }], blocked: [],
          waiting: [{ item: 2, title: "List a contact's threads" }, { item: 3, title: "Reply in a thread" }, { item: 4, title: "Move old messages into threads" }] },
        updatedAt: new Date(Date.now() - 47 * 60_000).toISOString(), updatedHow: "updated", changedSince: { files: 12, more: false } };
      const total = Array.from(text).length + Array.from(progressText).length;
      await routeApiEndpoint(page, `/vibe64/sessions/${session.sessionId}/work-plan`, route => fulfillJson(route, {
        ok: true, sessionId: session.sessionId, available: true, status: "active", title: current.title, revision: current.revision,
        built: 0, checked: 0, total: 4, archiveId: "", current, history: [], text, progressRevision: current.progressRevision,
        progressAvailable: true, progressText, offset: 0, nextOffset: total, totalCharacters: total, hasMore: false
      }));
      await page.goto(`${server.url}${DEVELOPMENT_PATH}`);
      await expect(page.getByLabel("Message AI assistant")).toBeVisible();
      await expect(page.locator(".assistant-transcript__system").filter({ hasText: note })).toHaveCount(1);
      await expect(page.getByText(note, { exact: true })).toHaveCount(1);
      // The chat's next step: where the plan is, and the fact that it is behind.
      await expect(page.getByTestId("vibe64-next-step").locator(".vibe64-next-step__headline"))
        .toHaveText("Plan: 0 of 4 built, 0 tested · working on: Store contact threads · 12 files changed since the plan's last update");
      await page.getByRole("button", { name: "View active plan", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Plan and history", exact: true });
      await expect(dialog).toBeVisible();
      const freshness = dialog.getByTestId("vibe64-plan-freshness");
      await expect(freshness).toContainText("Updated 47 min ago");
      await expect(freshness).toContainText("12 files changed since");
      await page.screenshot({ path: testInfo.outputPath(`plan-freshness-${width}.png`) });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await dialog.getByRole("button", { name: "Close plan", exact: true }).click();
      expect(server.state.messages).toEqual([]);
    } finally {
      await page.close();
      await server.close();
    }
  });
}

test("@plan-freshness a question while the plan's last item is still open shows the plan as needing the person, never as implementing", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const server = await assistantStatusServer();
  try {
    const session = server.state.session;
    session.agentSession.turn.active = false;
    // The turn ended asking the person, the last item not built yet: a real question, which waits for its answer.
    server.state.conversationLog = [
      { turnId: "000001", user: { role: "user", messageId: "request-1", text: "Implement the plan." },
        assistant: { role: "assistant", text: "Old messages need a contact id.\n\n[1] Which contact id should old messages use?\n" +
          "Possible answers:\n- The email address (recommended)\n- The phone number" } }
    ];
    const text = "Status: active\n# Contact threads\n\n- [~] Store contact threads\n- [~] List a contact's threads\n" +
      "- [~] Reply in a thread\n- [ ] Move old messages into threads\n";
    const progressText = "# Progress\n\nThe migration waits for the contact id.\n";
    const current = { title: "Contact threads", status: "active", revision: "c".repeat(64), progressRevision: "d".repeat(64),
      step: { step: "implementation", items: 4, built: 3, tested: 0, working: [], ready: [{ item: 4, title: "Move old messages into threads" }], blocked: [], waiting: [] },
      updatedAt: new Date().toISOString(), updatedHow: "updated", changedSince: { files: 0, more: false } };
    const total = Array.from(text).length + Array.from(progressText).length;
    await routeApiEndpoint(page, `/vibe64/sessions/${session.sessionId}/work-plan`, route => fulfillJson(route, {
      ok: true, sessionId: session.sessionId, available: true, status: "active", title: current.title, revision: current.revision,
      built: 3, checked: 0, total: 4, archiveId: "", current, history: [], text, progressRevision: current.progressRevision,
      progressAvailable: true, progressText, offset: 0, nextOffset: total, totalCharacters: total, hasMore: false
    }));
    await page.goto(`${server.url}${DEVELOPMENT_PATH}`);
    await expect(page.getByLabel("Message AI assistant")).toBeVisible();
    const card = page.getByTestId("vibe64-next-step");
    await expect(card.locator(".vibe64-next-step__headline")).toHaveText("The assistant needs you");
    await expect(card).toContainText("It asked 1 question. Answer below; your reply goes back to it.");
    await expect(card).not.toContainText("working on");
    // Since cfd0ce043 the card is one row and its supporting line sits behind More: More is its one button, never an action.
    const more = card.getByRole("button", { name: "Show more", exact: true });
    await expect(card.getByRole("button")).toHaveCount(1);
    await expect(more).toBeVisible();
    const asked = card.getByText("It asked 1 question. Answer below; your reply goes back to it.", { exact: true });
    await expect(asked).toBeHidden();
    await more.click();
    await expect(asked).toBeVisible();
    await expect(card.getByRole("button")).toHaveCount(1);
    await expect(card.getByRole("button", { name: "Show less", exact: true })).toBeVisible();
    expect(server.state.messages).toEqual([]);
  } finally {
    await page.close();
    await server.close();
  }
});
