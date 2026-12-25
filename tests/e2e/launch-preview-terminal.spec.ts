import { expect, test, type Page, type Request as PlaywrightRequest, type Route } from "@playwright/test";
import { expectSteady, openMenu } from "./support/settled-ui";
import { createServer as createHttpServer, request as requestHttp, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFile, writeFile } from "node:fs/promises";
import { createPreviewPreparationFixture } from "../fixtures/previewPreparation.js";
import { assistantStatusServer, relayConversation } from "./support/assistant-status-server";

import {
  injectLaunchPreviewBridge
} from "../../packages/vibe64-terminals/src/server/launchPreviewBridge.js";
import {
  createLaunchPreviewProxyRegistry
} from "../../packages/vibe64-terminals/src/server/launchPreviewProxy.js";
import {
  PREVIEW_IDENTITY_CONTROL_PATH
} from "../../packages/vibe64-core/src/server/previewAuth.js";
import {
  sourceEditorFilePolicy,
  sourceEditorPathExcluded
} from "../../packages/vibe64-source-editor/src/server/filePolicy.js";

import {
  BASE_URL,
  DASHBOARD_PATH,
  DEVELOPMENT_PATH,
  SCOPED_API_PREFIX,
  sessionRuntimeRoot
} from "./support/base-shell-data";
import {
  mockProjectGateReady
} from "./support/base-shell-mocks";
import { touchTarget } from "./support/touch-target";
import { atOtherWidths, expectUsable } from "./support/other-widths";

// A behaviour that ran in full at several widths runs once, at the narrowest of them, and checks at each of its other
// widths only what the width changes (./support/other-widths): once at each layout state where it acted, the controls
// it used and the region it worked in are usable in that width's own layout, every assertion that reads the layout runs
// there too, and the page opens afresh at that width through that width's own navigation. Its widths keep the sizes
// they had. A behaviour of a few seconds whose merge cost about as much as its other widths' runs (a fresh load and a
// visit per state at each of them) keeps its per-width tests, and so does one whose event happens differently at each
// width: a preview that starts by itself on a wide first load and through Show project on a narrow one (preview
// preparation, race and contention), or an update that arrives while a draft is focused beside a project side that only
// a wide screen shows (rebase discovery). Checked in place, the event would happen at one width only.
function widthsOf(...sizes: Array<[number, number]>) {
  return sizes.map(([width, height]) => ({ name: `${width}px`, width, height }));
}
type Width = ReturnType<typeof widthsOf>[number];

// The session area (the chat column and the project side; the side a narrow screen does not show is display: none),
// and the settings of the shown session.
const SESSION_AREA = ".studio-ai-sessions";
const SHOWN_SETTINGS = ".studio-ai-session-runtime:not([style*='display: none']) .project-settings";

// The root must be one shown element: expectUsable checks the first match, so a selector that also matched a hidden
// session's copy could check that copy instead.
async function expectUsableIn(page: Page, root: string, width: string) {
  await expect(page.locator(root), `${root} at ${width}`).toBeVisible();
  await expectUsable(page, root, width);
}

const SESSION_ID = "session-renderer";
const TARGET_APP_URL = "http://127.0.0.1:4103/home";
const PROXY_APP_URL = "http://127.0.0.1:49000/home";
const TEST_ASSISTANT_CATALOG_REVISION = `sha256:${"a".repeat(64)}`;
// A Preview start names itself (`newLaunchStartId`), so its held or lost answer is followed to that start.
const LAUNCH_START_ID = /^start_[a-f0-9]{32}$/u;

// Runs at 390px. The setup card shows on the first load, so each other width opens the page first through its own
// navigation (the Env link in the screen, the card's controls usable); the opened card is checked there in place.
for (const kind of ["web", "terminal", "finite", "none"]) {
  test(`@starter-requirements ${kind} setup`, async ({ page }) => {
    const [width, ...otherWidths] = widthsOf([390, 900], [768, 900], [1280, 900]);
    await mockLaunchTerminalSocket(page);
    const targets = kind === "none" ? [] : [{
      id: "app",
      label: "Run project",
      default: true,
      available: false,
      mode: kind === "finite" ? "finite" : "interactive",
      presentation: kind === "finite" ? null : { kind },
      downloads: [],
      disabledReason: "Object storage requires OBJECT_STORE_TOKEN."
    }];
    await mockLaunchSession(page, { initialLaunchStatus: idleLaunchStatusPayload(targets) });
    let configured = false;
    await page.route("**/vibe64/onboarding?*", (route) => fulfillJson(route, {
      ok: true, available: true, inspection: { state: "ready", diagnostics: [] }, templates: [],
      environmentSetup: { missingKeys: configured ? [] : ["OBJECT_STORE_TOKEN"], warning: "" }
    }));
    const heading = page.getByRole("heading", { name: "Set up your project's environment" });
    const env = page.getByRole("link", { name: "Open Development Env", exact: true });
    const requiredConfiguration = page.getByText("Required configuration", { exact: true });
    const recheck = page.getByRole("button", { name: "Recheck setup", exact: true });
    const open = async (at: Width) => {
      await page.setViewportSize(at);
      await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
      if (at.width <= 960) {
        await page.getByRole("button", { name: "Show project", exact: true }).click();
      }
      await expect(heading).toBeVisible();
      await expect(env).toHaveAttribute("href", `${DASHBOARD_PATH}/env`);
      await expect(env).toBeInViewport();
    };
    for (const other of otherWidths) {
      await open(other);
      await requiredConfiguration.click({ trial: true });
      await recheck.click({ trial: true });
      await expectUsableIn(page, SESSION_AREA, other.name);
    }
    await open(width);
    await requiredConfiguration.click();
    await expect(page.getByText("OBJECT_STORE_TOKEN", { exact: true })).toBeVisible();
    if (kind === "none") {
      await expect(page.getByText("No runnable output is declared. You can continue working in the conversation.", { exact: true })).toBeVisible();
    }
    await atOtherWidths(page, otherWidths, async (other) => {
      await expect(heading).toBeVisible();
      await expect(page.getByText("OBJECT_STORE_TOKEN", { exact: true })).toBeVisible();
      if (kind === "none") {
        await expect(page.getByText("No runnable output is declared. You can continue working in the conversation.", { exact: true })).toBeVisible();
      }
      await recheck.click({ trial: true });
      await expectUsableIn(page, SESSION_AREA, other.name);
    });
    configured = true;
    await recheck.click();
    await expect(env).toHaveCount(0);
    if (kind !== "web") {
      await expect(page.getByPlaceholder("Preview URL unavailable")).toHaveCount(0);
    }
  });
}

// The first load is at 1440px; the behaviour then runs at 390px from the reload it always made, and before each Update
// and at its end checks the session's controls at 1440px in place.
test("@update-icon failed Update retains Rebase until success", async ({ page }) => {
  const [width, wide] = widthsOf([390, 844], [1440, 844]);
  await page.setViewportSize(wide);
  await mockLaunchTerminalSocket(page);
  await mockLaunchSession(page);
  let behind = true;
  let attempts = 0;
  await page.route("**/sessions/*/work", (route) => fulfillJson(route, {
    checkedAt: new Date().toISOString(),
    ok: true,
    unsaved: true,
    updateAvailable: behind,
    updateOperation: behind ? {
      code: "vibe64_session_update_conflict",
      error: "The document conflicts with the latest saved version.",
      operationId: "failed-update",
      status: "failed"
    } : null
  }));
  await page.route("**/sessions/*/updates/apply", async (route) => {
    attempts += 1;
    behind = attempts < 2;
    await fulfillJson(route, behind
      ? { ok: false, code: "vibe64_session_update_conflict", error: "The document still conflicts." }
      : { ok: true, status: "updated" });
  });
  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
  const rebase = page.getByRole("button", { name: "Update session", exact: true });
  const save = page.getByRole("button", { name: "Review selected session changes", exact: true });
  await expect(rebase).toBeEnabled();
  await expect(save).toHaveCount(0);
  await rebase.click({ trial: true });
  await expectUsableIn(page, SESSION_AREA, wide.name);
  await page.setViewportSize(width);
  await page.reload();
  await expect(rebase).toBeEnabled();
  await expect(save).toHaveCount(0);
  const checkWide = (control: typeof rebase) => atOtherWidths(page, [wide], async (other) => {
    await expect(control).toBeEnabled();
    await control.click({ trial: true });
    await expectUsableIn(page, SESSION_AREA, other.name);
  });
  await checkWide(rebase);
  await rebase.click();
  await expect.poll(() => attempts).toBe(1);
  await expect(rebase).toBeEnabled();
  await checkWide(rebase);
  await rebase.click();
  await expect.poll(() => attempts).toBe(2);
  await expect(save).toBeEnabled();
  await expect(rebase).toHaveCount(0);
  await checkWide(save);
});

// On 24 Nov 2026 a hosted Update session from main showed its connected repositories' progress, then "Request
// failed with status 504." about a minute in, while the Update went on at the server: it ran inside its request, which
// the hosted edge ends after about a minute. The Update request now answers as soon as the work has started; the
// notice shows the work's progress and outcome from its task, and a lost answer is followed the same way.
for (const answer of ["started", "lost to the edge"]) {
  test(`@update-background an Update whose request ${answer === "started" ? "answers once it starts" : "the edge cut off"} shows its task's progress and outcome`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await mockLaunchTerminalSocket(page);
    const session: Record<string, unknown> = { ...sessionPayload(), revision: 1 };
    await mockLaunchSession(page, { session });
    const startedAt = new Date().toISOString();
    const task: Record<string, unknown> = {
      events: [{ at: startedAt, kind: "update-started", message: "Updating this session (rebase).", status: "running" }],
      id: "update-session", operationId: "update-background", startedAt, status: "running", updatedAt: startedAt
    };
    let behind = true;
    let started = false;
    // The session's detail and work inspection show the task as the server records it.
    const record = async (patch: Record<string, unknown>, reason: string) => {
      Object.assign(task, patch, { updatedAt: new Date().toISOString() });
      session.backgroundTasks = [{ ...task, events: [...(task.events as unknown[])] }];
      session.revision = Number(session.revision) + 1;
      await publishChatSessionChange(page, { reason, sessionId: SESSION_ID });
    };
    const running = () => started && task.status === "running";
    // The project's main the update checks report; the session is on it once updated.
    const canonicalCommit = "main-after-genesis-compiler";
    await page.route("**/sessions/*/work", (route) => fulfillJson(route, {
      activeOperation: running() ? { kind: "update", operationId: task.operationId } : null,
      canonicalCommit,
      checkedAt: new Date().toISOString(),
      ok: true,
      unsaved: true,
      updateAvailable: behind,
      updateOperation: started ? task : null
    }));
    await page.route("**/sessions/*/updates/check", (route) => fulfillJson(route, {
      canonicalCommit, checkedAt: new Date().toISOString(), ok: true, updateAvailable: behind
    }));
    let starts = 0;
    await page.route("**/sessions/*/updates/apply", async (route) => {
      starts += 1;
      // The server records the start before it answers.
      started = true;
      session.backgroundTasks = [{ ...task }];
      session.revision = Number(session.revision) + 1;
      if (answer === "started") {
        await fulfillJson(route, { ok: true, operation: task, operationId: task.operationId, running: true }, { status: 202 });
      } else {
        await route.fulfill({ body: "<html><body>504 Gateway Time-out</body></html>", contentType: "text/html", status: 504 });
      }
    });
    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
    const update = page.getByRole("button", { name: "Update session", exact: true });
    await expect(update).toBeEnabled();
    await update.click();
    await expect.poll(() => starts).toBe(1);
    // The server announces the start it recorded; a page whose answer was lost reads it from the session's work.
    if (answer === "started") await publishChatSessionChange(page, { reason: "session-update-started", sessionId: SESSION_ID });
    const notice = page.locator(".vibe64-temporary-action-terminal__line:visible");
    await expect(notice.filter({ hasText: "Updating this session (rebase)." })).toBeVisible();
    await expect(update).toBeDisabled();
    await record({ events: [...(task.events as unknown[]), {
      at: new Date().toISOString(), kind: "connected", message: "[Connected] genesis-compiler updated to 5c179f06d770.", status: "running"
    }] }, "session-update-progress");
    await expect(notice.filter({ hasText: "[Connected] genesis-compiler updated to 5c179f06d770." })).toBeVisible();
    await expect(update).toBeDisabled();
    await expect(page.getByText(/Request failed with status/u)).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath("update-running.png") });
    if (answer === "started") {
      const conflictRecovery = { conflictPaths: ["genesis/stack.md"], connectedRepository: "genesis-compiler", reviewId: "review-1" };
      await record({
        code: "vibe64_session_update_conflict", conflictPaths: ["genesis/stack.md"], conflictRecovery,
        connectedRepository: "genesis-compiler", error: "genesis-compiler conflicts with main in genesis/stack.md.",
        events: [...(task.events as unknown[]), { at: new Date().toISOString(), kind: "update-failed",
          message: "genesis-compiler conflicts with main in genesis/stack.md.", status: "failed" }],
        status: "failed"
      }, "session-update-failed");
      await expect(page.getByText(/Update session( from main)? needs attention/u).first()).toBeVisible();
      await expect(page.getByText("genesis-compiler conflicts with main in genesis/stack.md.").first()).toBeVisible();
      await expect(page.getByRole("button", { name: "Review resolved conflicts", exact: true })).toBeVisible();
    } else {
      behind = false;
      await record({
        events: [...(task.events as unknown[]), { at: new Date().toISOString(), kind: "updated",
          message: "This session was updated.", status: "ready" }],
        status: "ready"
      }, "session-update-completed");
      await expect(page.getByText(/needs attention/u)).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Review selected session changes", exact: true })).toBeEnabled();
      await expect(update).toHaveCount(0);
    }
    await expect(page.getByText(/Request failed with status/u)).toHaveCount(0);
    expect(starts).toBe(1);
    await page.screenshot({ path: testInfo.outputPath("update-outcome.png") });
  });
}

for (const width of [390, 1440]) {
  for (const first of ["HTTP", "realtime"]) {
    test(`@rebase-discovery ${first} shows Rebase before work inspection at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 844 });
      await mockLaunchTerminalSocket(page);
      const sessions = ["Alpha", "Beta", "Gamma"].map((sessionName, index) => sessionPayload({
        sessionId: index ? `session-${sessionName}` : SESSION_ID, sessionName
      }));
      const targetId = sessions[1].sessionId;
      await mockLaunchSession(page, {
        session: sessions[0], sessionList: sessions
      });
      const checkGate = Promise.withResolvers<void>();
      const workGate = Promise.withResolvers<void>();
      const confirmed = {
        ok: true, canonicalCommit: "new-version", checkedAt: "2026-09-08T10:00:00.000Z", updateAvailable: true
      };
      let targetChecks = 0;
      let targetWorkReads = 0;
      let workFinished = false;
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await page.route("**/sessions/*/work", async (route) => {
        const target = route.request().url().includes(`/${targetId}/`);
        if (target) { targetWorkReads += 1; await workGate.promise; workFinished = true; }
        await fulfillJson(route, {
          ok: true, canonicalCommit: target ? "new-version" : "old-version",
          unsaved: true, changedPaths: ["app.js"], updateAvailable: target
        });
      });
      await page.route("**/sessions/*/updates/check", async (route) => {
        if (route.request().url().includes(`/${targetId}/`)) {
          targetChecks += 1;
          await checkGate.promise;
          await fulfillJson(route, confirmed);
        } else {
          await fulfillJson(route, { ok: true, canonicalCommit: "old-version", updateAvailable: false });
        }
      });
      try {
        await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
        await page.locator(`[data-vibe64-session-id='${targetId}']:visible`).click();
        await expect.poll(() => targetChecks).toBe(1);
        const chat = page.locator(".studio-autopilot:visible");
        const composer = chat.locator("textarea").last();
        await composer.fill("Keep this draft while checking for updates.");
        await composer.focus();
        const notify = () => publishChatSessionChange(page, {
          reason: "session-repository-checked", sessionId: targetId, repositoryUpdateCheck: confirmed
        });
        if (first === "realtime") await notify();
        else checkGate.resolve();
        const update = chat.getByRole("button", { name: "Update session", exact: true });
        await expect(update).toBeEnabled({ timeout: 1500 });
        expect(workFinished).toBe(false);
        await expect(composer).toHaveValue("Keep this draft while checking for updates.");
        await expect(composer).toBeFocused();
        const reads = targetWorkReads;
        if (first === "realtime") checkGate.resolve();
        else await notify();
        await expect(update).toBeEnabled();
        await page.screenshot({ path: testInfo.outputPath("rebase-before-work.png"), animations: "disabled" });
        expect(targetWorkReads).toBe(reads);
        workGate.resolve();
        await expect.poll(() => workFinished).toBe(true);
        await expect(update).toBeEnabled();
        await expect(page.getByText("Attention required", { exact: true })).toHaveCount(0);
        expect(errors).toEqual([]);
      } finally {
        checkGate.resolve();
        workGate.resolve();
      }
    });
  }
}

for (const width of [390, 1440]) {
  test(`@save-realtime sibling tabs and header show Update before rechecking finishes at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await mockLaunchTerminalSocket(page);
    const sessions = ["Alpha", "Beta", "Gamma"].map((sessionName, index) => sessionPayload({
      sessionId: index ? `session-${sessionName}` : SESSION_ID,
      sessionName
    }));
    await mockLaunchSession(page, {
      session: sessions[0],
      sessionList: sessions
    });
    let notified = false;
    let checked = false;
    let releaseCheck: () => void = () => {};
    const checkGate = new Promise<void>((resolve) => { releaseCheck = resolve; });
    await page.route("**/sessions/*/work", (route) => fulfillJson(route, {
      canonicalCommit: checked ? "new-version" : "old-version",
      checkedAt: new Date().toISOString(),
      changedPaths: ["app.js"],
      ok: true,
      unsaved: true,
      updateAvailable: checked
    }));
    await page.route("**/sessions/*/updates/check", async (route) => {
      if (notified) await checkGate;
      await fulfillJson(route, {
        canonicalCommit: checked ? "new-version" : "old-version",
        ok: true,
        updateAvailable: checked
      });
    });
    try {
      await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
      const chat = page.locator(".studio-autopilot:visible");
      const save = chat.getByRole("button", { name: "Review selected session changes", exact: true });
      const update = chat.getByRole("button", { name: "Update session", exact: true });
      for (const session of sessions.slice(1)) {
        await page.locator(`[data-vibe64-session-id='${session.sessionId}']:visible`).click();
        await expect(save).toBeEnabled();
      }
      notified = true;
      for (const session of sessions.slice(1)) {
        await publishChatSessionChange(page, {
          canonicalCommit: "new-version",
          reason: "repository-canonical-changed",
          sessionId: session.sessionId,
          sourceSessionId: SESSION_ID
        });
      }
      for (const session of sessions.slice(1)) {
        await page.locator(`[data-vibe64-session-id='${session.sessionId}']:visible`).click();
        await expect(update).toBeVisible({ timeout: 1000 });
        await expect(save).toHaveCount(0);
      }
      await page.screenshot({ path: testInfo.outputPath("update-before-check.png"), animations: "disabled" });
      checked = true;
      releaseCheck();
      await expect(update).toBeEnabled();
      await expect(save).toHaveCount(0);
    } finally {
      releaseCheck();
    }
  });
}

for (const width of [1440, 390]) {
  for (const changeEnvironment of [false, true]) {
    test(`@preview-preparation real preview ${changeEnvironment ? "waits for changed environment" : "starts while assistant admission is occupied"} at ${width}px`, async ({ page }, testInfo) => {
      const previousNamespace = process.env.VIBE64_RUNTIME_NAMESPACE;
      process.env.VIBE64_RUNTIME_NAMESPACE = "preview-preparation-browser";
      let publishReady = async () => {};
      // Assigned inside the try, so a failed setup still restores the namespace; the finally closes it only if it exists.
      let fixture!: Awaited<ReturnType<typeof createPreviewPreparationFixture>>;
      let release = async () => {};
      try {
        fixture = await createPreviewPreparationFixture({
          publishSessionChanged: {
            async outputTarget(_sessionId, event) {
              if (event.reason === "output-target-ready") await publishReady();
            }
          }
        });
        await fixture.prepare();
        if (changeEnvironment) {
          await writeFile(fixture.stackPath, (await readFile(fixture.stackPath, "utf8")).replace("`initial`", "`updated`"));
        }
        release = await fixture.holdAssistantLock();
        await page.setViewportSize({ width, height: 1000 });
        await mockLaunchTerminalSocket(page, { terminalSocketNeverSettles: true });
        const launch = await mockLaunchSession(page);
        publishReady = launch.publishLaunchReady;
        let starts = 0;
        await page.route("**/outputs?*", async (route) => {
          await fulfillJson(route, await fixture.terminals.outputTargetStatus(fixture.sessionId));
        });
        await page.route("**/output-runs", async (route) => {
          starts += 1;
          const result = await fixture.terminals.startOutputTargetTerminal(fixture.sessionId, route.request().postDataJSON());
          await fulfillJson(route, result, { status: result.ok === false ? 409 : 200 });
        });
        await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
        if (width < 600) await page.getByRole("button", { name: "Show project" }).click();
        if (changeEnvironment) {
          // Preparing the changed environment waits for the held source lock
          // instead of failing, so releasing it lets the same start finish.
          await expect.poll(() => starts).toBe(1);
          await expect(page.getByText("Starting preview: Preview fixture.", { exact: true })).toBeVisible();
          await page.screenshot({ path: testInfo.outputPath("real-preparation-waiting.png") });
          await release();
        }
        const preview = page.frameLocator(".vibe64-launch-controls__preview-frame");
        // The real preview process starts and answers here: whole tests took 9.8 to 11.0 s on a test machine (tf42, 24 Dec
        // 2026), most of it this wait, so the 10 s expect default would sit at its edge under load.
        await expect(preview.getByRole("heading", { name: `Preview works: ${changeEnvironment ? "updated" : "initial"}` })).toBeVisible({ timeout: 15_000 });
        expect(starts).toBe(1);
        await expect(page.getByText("Another assistant operation is starting. Try again in a moment.", { exact: true })).toHaveCount(0);
        if (!changeEnvironment) {
          expect((await fixture.runtime.store.runSessionExclusive(fixture.sessionId, "agent-write-mode", () => null)).acquired).toBe(false);
        }
        await page.screenshot({ path: testInfo.outputPath("real-preview-running.png") });
      } finally {
        try {
          await page.unrouteAll({ behavior: "wait" });
          await release();
          await fixture?.close();
        } finally {
          if (previousNamespace === undefined) delete process.env.VIBE64_RUNTIME_NAMESPACE;
          else process.env.VIBE64_RUNTIME_NAMESPACE = previousNamespace;
        }
      }
    });
  }
}
const PERSONAL_ASSISTANT_ACCESS = Object.freeze({
  accessLabel: "Personal use",
  available: true,
  canUse: true,
  nativeCanUse: true,
  ok: true,
  ownerOnly: true,
  purposes: Object.fromEntries(
    ["junior", "senior", "helper", "fix", "source_explanation", "prompt_hint", "auto"].map((purpose) => [purpose, { available: true }])
  )
});
type SourceExplanationPayload = Record<string, unknown>;
type SourceExplanationResponse = unknown[] | ((payload: SourceExplanationPayload) => unknown[]);
type PreviewIdentitySelector = {
  type: "email" | "login" | "user-id";
  value: string;
};
type PreviewIdentitySelection = {
  displayName?: string;
  mode: string;
  name?: string;
  selector?: PreviewIdentitySelector;
};
type PreviewIdentityExchangeResult = {
  code?: string;
  error?: string;
  identity?: Record<string, unknown> | null;
  ok?: boolean;
  signedOut?: boolean;
  status?: number;
};
type AttachmentUpload = {
  bytes: Buffer;
  contentType: string;
  fileName: string;
};

function assistantCatalogPayload({ includeOpenCode = false }: {
  includeOpenCode?: boolean;
} = {}) {
  const codex = {
    agents: [{
      id: "codex",
      label: "Codex",
      mode: "primary"
    }],
    authentication: {
      management: "account-owner",
      modes: ["oauth", "api-key"]
    },
    defaults: {
      agentId: "codex",
      modelId: "gpt-5.6-sol",
      modelProviderId: "openai",
      variantId: "xhigh"
    },
    engineId: "codex",
    health: {
      status: "ready"
    },
    label: "Codex",
    modelProviders: [{
      connected: true,
      connectionStatus: "connected",
      id: "openai",
      label: "OpenAI",
      models: [{
        id: "gpt-5.6-sol",
        label: "GPT-5.6 Sol",
        status: "available",
        variants: [{
          id: "xhigh",
          label: "Extra high"
        }]
      }]
    }],
    revision: TEST_ASSISTANT_CATALOG_REVISION,
    schema: "vibe64.assistant-capabilities.v1",
    transportId: "codex_app_server"
  };
  return {
    engines: includeOpenCode
      ? [codex, {
          agents: [{ id: "build", label: "Build", mode: "primary" }],
          authentication: { management: "account-owner", modes: ["api-key"] },
          defaults: {
            agentId: "build",
            modelId: "glm-5.3",
            modelProviderId: "zai-coding-plan",
            variantId: "high"
          },
          engineId: "opencode",
          health: { status: "ready" },
          label: "OpenCode",
          modelProviders: [{
            connected: true,
            connectionStatus: "connected",
            id: "zai-coding-plan",
            label: "Z.AI Coding Plan",
            models: [{
              id: "glm-5.3",
              label: "GLM-5.3",
              status: "available",
              variants: [{ id: "high", label: "High" }]
            }]
          }],
          revision: TEST_ASSISTANT_CATALOG_REVISION,
          schema: "vibe64.assistant-capabilities.v1",
          transportId: "opencode_server"
        }]
      : [codex],
    ok: true
  };
}

async function submitAssistantSessionDialog(page: Page, {
  doubleSubmit = false
}: {
  doubleSubmit?: boolean;
} = {}) {
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  const submitButton = dialog.locator(".vibe64-assistant-dialog__actions button").last();
  await expect(submitButton).toHaveText("Create session");
  await expect(submitButton).toBeEnabled();
  if (doubleSubmit) {
    await submitButton.evaluate((element) => {
      const button = element as HTMLButtonElement;
      button.focus();
      button.click();
      button.click();
    });
  } else {
    await submitButton.click();
  }
  return submitButton;
}

async function readMultipartAttachment(request: PlaywrightRequest): Promise<AttachmentUpload> {
  const contentType = String(request.headers()["content-type"] || "");
  const body = request.postDataBuffer();
  if (!/^multipart\/form-data;\s*boundary=/iu.test(contentType) || !body) {
    throw new Error("Expected one multipart attachment upload.");
  }
  const multipartRequest = new globalThis.Request("http://vibe64.test/attachment", {
    body,
    headers: {
      "content-type": contentType
    },
    method: "POST"
  });
  const formData = await multipartRequest.formData();
  const fieldNames = [...formData.keys()];
  const file = formData.get("file");
  if (
    fieldNames.length !== 1 ||
    fieldNames[0] !== "file" ||
    !file ||
    typeof file === "string"
  ) {
    throw new Error("Expected multipart upload field named file.");
  }
  return {
    bytes: Buffer.from(await file.arrayBuffer()),
    contentType: String(file.type || "application/octet-stream"),
    fileName: String(file.name || "attachment")
  };
}

async function openSessionDashboardTool(page: Page, label: string) {
  await page.getByRole("tab", {
    name: "Dashboard"
  }).click();
  const dashboardNav = page.locator(".section-container-shell__nav");
  await expect(dashboardNav.getByLabel("Active session navigation")).toBeVisible();
  await dashboardNav.locator(".vibe64-active-session-nav-item.v-list-item", {
    hasText: label
  }).click();
}

for (const width of [390, 1440]) {
  test(`@preview-suspend unloads only the displayed page and resumes its route at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await mockLaunchTerminalSocket(page);
    await mockLaunchSession(page);
    const outputWrites: string[] = [];
    page.on("request", request => {
      if (request.method() !== "GET" && /\/output-runs(?:\/|$)/u.test(new URL(request.url()).pathname)) {
        outputWrites.push(request.url());
      }
    });
    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
    if (width < 600) {
      await page.getByRole("button", { name: "Show project", exact: true }).click();
      await page.getByRole("button", { name: "Show preview controls" }).click();
    }
    const frame = page.locator(".vibe64-launch-controls__preview-frame");
    await expect(page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app")).toBeVisible();
    const original = await (await frame.elementHandle())!.contentFrame();
    await original!.evaluate(() => {
      history.pushState({}, "", "/jobs?status=open#today");
      const nested = document.createElement("iframe");
      nested.srcdoc = "<p>Nested preview</p>";
      document.body.append(nested);
    });
    await expect(page.getByLabel("Preview URL")).toHaveValue("/jobs?status=open#today");
    const suspend = page.getByRole("button", { name: "Suspend preview", exact: true });
    await expect(suspend).toBeInViewport();
    await suspend.click();
    await expect(frame).toHaveCount(0);
    expect(original!.isDetached()).toBe(true);
    await expect(page.getByText("Preview suspended", { exact: true })).toBeVisible();
    await expect(page.getByText(/Unsaved page changes may be lost/u)).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("preview-suspended.png") });
    await page.getByRole("button", { name: "Resume preview", exact: true }).first().click();
    await expect(frame).toHaveAttribute("src", /\/jobs\?status=open#today$/u);
    await expect(page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app")).toBeVisible();
    expect(outputWrites).toEqual([]);
  });
}

test("@preview-lifecycle renders through the proxy and displays the target URL", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  await mockLaunchSession(page);

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  const previewFrame = page.locator(".vibe64-launch-controls__preview-frame");
  await expect(previewFrame).toBeVisible();
  await expect(previewFrame).toHaveAttribute("src", /http:\/\/127\.0\.0\.1:49000\/home/u);
  await expect(
    page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app")
  ).toBeVisible();
  await expect(page.getByLabel("Preview URL")).toHaveValue("/home");
  await expect(
    page.locator(".studio-home-shell-preview-toolbar-host .vibe64-launch-controls__toolbar")
  ).toBeVisible();
});

// The page clock runs a second at a time until done() holds, as that much time passing would, instead of the test
// waiting out the page's own timers (the starting page's check once a second, the editor's status recovery).
async function runPageClockUntil(page: Page, done: () => boolean | Promise<boolean>) {
  await expect.poll(async () => {
    if (await done()) return true;
    await page.clock.runFor(1_000);
    return false;
  }).toBe(true);
}

test("@preview-lifecycle a page caught while the target is down opens the app by itself once the target answers", async ({ page }) => {
  const target = await proxiedTargetThatIsDown((url) => url === "/next"
    ? "<h1>Next page</h1>"
    : '<h1>App is back</h1><a href="/next">Next page</a>');
  try {
    const requests: PlaywrightRequest[] = [];
    page.on("request", (request) => {
      if (request.url().startsWith(target.proxyOrigin)) requests.push(request);
    });
    const documents = () => requests.filter((request) => request.isNavigationRequest()).length;
    await page.clock.install();
    await mockLaunchTerminalSocket(page);
    await mockLaunchSession(page, { initialLaunchStatus: launchStatusPayload({ previewHref: target.previewHref }) });

    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

    const preview = page.frameLocator(".vibe64-launch-controls__preview-frame");
    await expect(preview.getByText("Starting preview.", { exact: true })).toBeVisible();
    // It checks again and again while staying the same page: nothing blinks.
    const loaded = documents();
    await runPageClockUntil(page, () => requests.filter((request) => request.resourceType() === "fetch").length > 2);
    expect(documents()).toBe(loaded);

    target.bringUp();

    const appIsBack = preview.getByRole("heading", { name: "App is back" });
    await runPageClockUntil(page, () => appIsBack.isVisible());
    await expect(appIsBack).toBeVisible();
    // The editor still follows the page, so it treated the reload as its own frame's.
    await preview.getByRole("link", { name: "Next page" }).click();
    await expect(preview.getByRole("heading", { name: "Next page" })).toBeVisible();
    await expect(page.getByLabel("Preview URL")).toHaveValue("/next");
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await target.close();
  }
});

test("@preview-identity the default identity waits for the app when the first page load meets the starting page", async ({ page }) => {
  const target = await proxiedTargetThatIsDown(() => "<h1>App is back</h1>");
  try {
    let exchanges = 0;
    await page.route(`${target.proxyOrigin}${PREVIEW_IDENTITY_CONTROL_PATH}`, async (route) => {
      exchanges += 1;
      await fulfillJson(route, {
        identity: {
          email: "ada@example.com",
          login: "",
          selector: { type: "email", value: "ada@example.com" },
          userId: "app-user-admin",
          username: "Ada App"
        },
        ok: true
      });
    });
    await page.clock.install();
    await mockLaunchTerminalSocket(page);
    const previewIdentity = previewIdentityCapability();
    await mockLaunchSession(page, {
      initialLaunchStatus: launchStatusPayload({ previewHref: target.previewHref, previewIdentity }),
      previewIdentity
    });

    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

    const preview = page.frameLocator(".vibe64-launch-controls__preview-frame");
    const identityButton = page.getByRole("button", { name: /Previewing as|Switching preview identity|Preview identity failed/u });
    await expect(preview.getByText("Starting preview.", { exact: true })).toBeVisible();
    await expect(identityButton).toHaveAttribute("aria-label", "Previewing as Identity not confirmed");
    expect(exchanges).toBe(0);

    target.bringUp();

    const appIsBack = preview.getByRole("heading", { name: "App is back" });
    await runPageClockUntil(page, () => appIsBack.isVisible());
    await expect(identityButton).toHaveAttribute("aria-label", "Previewing as admin — ada@example.com");
    await expect(appIsBack).toBeVisible();
    expect(exchanges).toBe(1);
  } finally {
    await page.unrouteAll({ behavior: "wait" });
    await target.close();
  }
});

test("@render-recovery keeps GitHub sessions and preview alive through navigation and resize", async ({ page }) => {
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.stack || error.message));
  page.on("console", (message) => {
    if (message.text().includes("JSKIT_ERROR_CAUSE")) {
      errors.push(message.text());
    }
    if (message.type() === "warning" && message.text().includes("Teleport")) {
      errors.push(message.text());
    }
  });
  await mockLaunchTerminalSocket(page);
  const sessions = ["Alpha", "Beta", "Gamma"].map((name, index) => {
    const session = sessionPayload({ sessionId: index ? `session-${name}` : SESSION_ID, sessionName: name });
    Object.assign(session.metadata, {
      github_repository: "example/project",
      session_git_command_actor_scope: "user",
      session_git_command_actor_user_key: "test-user"
    });
    return session;
  });
  await mockLaunchSession(page, { session: sessions[0], sessionList: sessions });
  await page.goto(`${BASE_URL}${DASHBOARD_PATH}/session`);
  await expect(page.getByLabel("Message AI assistant")).toBeVisible();
  for (let round = 0; round < 4; round += 1) {
    await page.setViewportSize({ width: round % 2 ? 1100 : 1440, height: 900 });
    await page.getByRole("tab", { name: "Preview", exact: true }).click();
    await expect(page.locator(".vibe64-launch-controls__preview-frame:visible")).toBeVisible();
    for (const session of sessions) {
      await page.locator(`.studio-autopilot:visible [data-vibe64-session-id='${session.sessionId}']`).click();
      await expect(page.locator(".studio-autopilot:visible").getByLabel("Message AI assistant")).toBeVisible();
      await page.locator(".studio-autopilot:visible").getByRole("button", { name: "Reload chat", exact: true }).click();
      expect(errors).toEqual([]);
    }
    await page.getByRole("tab", { name: "Dashboard", exact: true }).click();
    await page.goBack();
    await page.goForward();
    expect(errors).toEqual([]);
  }
  await page.evaluate(async () => {
    const root = document.querySelector("#app") as Element & { __vue_app__: { config: { globalProperties: { $router: { push: (path: string) => Promise<void> } } } } };
    await root.__vue_app__.config.globalProperties.$router.push("/app");
  });
  await page.goBack();
  await expect(page.locator(".studio-autopilot:visible").getByLabel("Message AI assistant")).toBeVisible();
  await page.setViewportSize({ width: 1200, height: 900 });
  expect(errors).toEqual([]);
});

test("@render-recovery creates three sessions while previews finish in the background", async ({ page }) => {
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.stack || error.message));
  page.on("console", (message) => {
    if (message.text().includes("JSKIT_ERROR_CAUSE")) {
      errors.push(message.text());
    }
  });
  await mockLaunchTerminalSocket(page);
  // Each session's preview page stays loading while the sessions are created, and finishes while they are switched.
  const launchSession = await mockLaunchSession(page, {
    holdPreviewResponses: true,
    sessionList: []
  });
  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
  for (let index = 1; index <= 3; index += 1) {
    await page.locator("button.studio-ai-sessions__create-button:visible").click();
    await submitAssistantSessionDialog(page);
    await expect(page.locator(".studio-ai-sessions__tab:visible")).toHaveCount(index);
  }
  launchSession.openPreviewResponses();
  for (let round = 0; round < 3; round += 1) {
    for (let index = 1; index <= 3; index += 1) {
      await page.locator(`.studio-autopilot:visible [data-vibe64-session-id='session-created-${index}']`).click();
      await page.setViewportSize({ width: index % 2 ? 1440 : 1100, height: 900 });
      await page.locator(".studio-autopilot:visible").getByRole("button", { name: "Reload chat", exact: true }).click();
      expect(errors).toEqual([]);
    }
  }
  await expect(page.locator(".vibe64-launch-controls__preview-frame:visible")).toBeVisible();
  await page.locator('.studio-home-shell-preview-toolbar-host button[title="Reload preview"]').click();
  await expect(page.frameLocator(".vibe64-launch-controls__preview-frame:visible").getByText("Preview app")).toBeVisible();
  expect(errors).toEqual([]);
});

test("@render-recovery completes hidden preview loads across toolbar moves", async ({ page }) => {
  page.setDefaultTimeout(10_000);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.stack || error.message));
  page.on("console", (message) => {
    if (message.text().includes("JSKIT_ERROR_CAUSE")) {
      errors.push(message.text());
    }
  });
  await mockLaunchTerminalSocket(page);
  const sessions = ["Alpha", "Beta", "Gamma"].map((sessionName, index) => sessionPayload({
    sessionId: index ? `session-${sessionName}` : SESSION_ID,
    sessionName
  }));
  // Each round's preview pages stay loading while the toolbar moves, and finish once it has moved.
  const launchSession = await mockLaunchSession(page, {
    holdPreviewResponses: true,
    previewIdentity: previewIdentityCapability(),
    previewIdentityExchange: () => ({ ok: true, identity: { email: "admin@example.com" } }),
    session: sessions[0], sessionList: sessions
  });
  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
  for (const session of sessions) {
    await page.locator(`.studio-autopilot:visible [data-vibe64-session-id='${session.sessionId}']`).click();
    await expect(page.locator(`.studio-ai-session-runtime[data-vibe64-session-runtime-id='${session.sessionId}'] iframe`)).toBeAttached();
  }
  for (let round = 0; round < 3; round += 1) {
    launchSession.closePreviewResponses();
    await page.getByRole("tab", { name: "Dashboard", exact: true }).click();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Show project", exact: true }).click();
    await page.getByRole("button", { name: "Go to preview", exact: true }).click();
    if (round === 0) await page.getByRole("button", { name: "Show preview controls" }).click();
    await page.locator('.studio-home-shell-preview-toolbar-host button[title="Reload preview"]').click();
    await page.getByRole("button", { name: "Show chat", exact: true }).click();
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.locator(".studio-autopilot:visible").getByRole("button", { name: "Reload chat", exact: true }).click();
    launchSession.openPreviewResponses();
    await expect(page.frameLocator(".vibe64-launch-controls__preview-frame:visible").getByText("Preview app")).toBeVisible();
    expect(errors).toEqual([]);
  }
});

for (const width of [1280, 768, 390]) {
  test(`@preview-setup-warning keeps the app and browser usable through Genesis warnings at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await mockLaunchTerminalSocket(page, { terminalSocketNeverSettles: true });
    const session = sessionPayload();
    session.agentSession.turn.active = true;
    const aiTaskStarts: Record<string, unknown>[] = [];
    const launch = await mockLaunchSession(page, { session, aiTaskStarts });
    let state = "attention";
    let failInspection = false;
    let reads = 0;
    await page.route("**/vibe64/onboarding?*", async (route) => {
      reads += 1;
      await fulfillJson(route, failInspection ? { ok: false, error: "Setup inspection unavailable." } : {
        ok: true,
        available: true,
        inspection: {
          state,
          nextAction: state === "ready" ? "work" : "repair",
          diagnostics: state === "ready" ? [] : [{
            code: "PROGRAM_SOURCE_MISSING",
            message: "genesis/program/contacts/upcoming-bookings.md:5: cites `src/components/contacts/ContactUpcomingBookings.vue`, which is not a file in the project; cite an existing source file by its path from the project root. See Program modules in `genesis --help`."
          }]
        },
        templates: []
      });
    });
    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
    const mainDraft = page.getByRole("textbox", { name: "Message AI assistant", exact: true });
    await mainDraft.fill("Keep my current task draft.");
    if (width <= 960) await page.getByRole("button", { name: "Show project", exact: true }).click();
    const frame = page.locator(".vibe64-launch-controls__preview-frame");
    const warning = page.locator(".project-preview__warning");
    await expect(frame).toBeVisible();
    await expect(page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app")).toBeVisible();
    await expect(warning).toContainText("ContactUpcomingBookings.vue");
    await expect(warning.getByRole("button", { name: "Fix it with AI" })).toBeEnabled();
    await expect(warning.getByRole("button", { name: "Recheck setup" })).toBeEnabled();
    const frameElement = await frame.elementHandle();
    const initialLoads = launch.getPreviewLoadCount();

    failInspection = true;
    await warning.getByRole("button", { name: "Recheck setup" }).click();
    await expect(warning).toContainText("Setup inspection unavailable.");
    await expect(warning.getByRole("button", { name: "Fix it with AI" })).toBeEnabled();
    await expect(frame).toBeVisible();
    expect(await frameElement?.evaluate((element) => element === document.querySelector(".vibe64-launch-controls__preview-frame"))).toBe(true);
    expect(launch.getPreviewLoadCount()).toBe(initialLoads);

    failInspection = false;
    state = "ready";
    await warning.getByRole("button", { name: "Recheck setup" }).click();
    await expect(warning).toHaveCount(0);
    expect(await frameElement?.evaluate((element) => element === document.querySelector(".vibe64-launch-controls__preview-frame"))).toBe(true);
    expect(launch.getPreviewLoadCount()).toBe(initialLoads);

    // Returning with a warm cache must show a new warning without replacing the iframe.
    state = "attention";
    if (width <= 960) {
      await page.getByRole("button", { name: "Go to dashboard", exact: true }).click();
      await page.getByRole("button", { name: "Go to preview", exact: true }).click();
    } else {
      await page.getByRole("tab", { name: "Dashboard", exact: true }).click();
      await page.getByRole("tab", { name: "Preview", exact: true }).click();
    }
    await expect(warning).toBeVisible();
    expect(await frameElement?.evaluate((element) => element === document.querySelector(".vibe64-launch-controls__preview-frame"))).toBe(true);
    expect(launch.getPreviewLoadCount()).toBe(initialLoads);

    if (width <= 960) await page.getByRole("button", { name: "Show preview controls" }).click();
    await expect(page.getByLabel("Preview URL", { exact: true })).toHaveValue("/home");
    const readsBeforeReload = reads;
    await page.locator('button[title="Reload preview"]').click();
    await expect.poll(() => launch.getPreviewLoadCount()).toBe(initialLoads + 1);
    expect(reads).toBe(readsBeforeReload);
    expect(launch.getLaunchStartPayloads()).toHaveLength(0);
    // With the Preview address bar showing, opening the app in a browser tab is one of its page actions.
    await expect(page.getByRole("form", { name: "Preview page", exact: true }).getByRole("button", { name: "Open browser", exact: true })).toBeEnabled();
    if (width <= 960) await page.getByRole("button", { name: "Collapse preview controls", exact: true }).click();
    await expect(frame).toBeVisible();
    const warningBox = await warning.boundingBox();
    const frameBox = await frame.boundingBox();
    expect((warningBox?.y || 0) + (warningBox?.height || 0)).toBeLessThanOrEqual(frameBox?.y || 0);
    expect(frameBox?.height).toBeGreaterThan(300);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`setup-warning-${width}.png`) });

    await warning.getByRole("button", { name: "Fix it with AI" }).click();
    // The server reads the setup's diagnostics itself; ai-task-kinds.spec.ts runs the task.
    await expect.poll(() => aiTaskStarts).toEqual([{ kind: "project-setup", input: { mode: "repair" } }]);
    if (width <= 960) await page.getByRole("button", { name: "Show chat", exact: true }).click();
    await expect(page.getByRole("button", { name: "Stop", exact: true })).toBeEnabled();
    await expect(mainDraft).toHaveValue("Keep my current task draft.");
  });
}

test("@preview-setup-warning choosing Preview while the Dashboard is still loading reads setup again", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await mockLaunchTerminalSocket(page, { terminalSocketNeverSettles: true });
  const launch = await mockLaunchSession(page);
  let state = "attention";
  let reads = 0;
  await page.route("**/vibe64/onboarding?*", async (route) => {
    reads += 1;
    await fulfillJson(route, {
      ok: true,
      available: true,
      inspection: state === "ready" ? { state, nextAction: "work", diagnostics: [] } : {
        state,
        nextAction: "repair",
        diagnostics: [{ code: "PROGRAM_SOURCE_MISSING", message: "genesis/program/missing.md:5: cites `src/Missing.vue`, which is not a file in the project; cite an existing source file by its path from the project root. See Program modules in `genesis --help`." }]
      },
      templates: []
    });
  });
  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
  const warning = page.locator(".project-preview__warning");
  await expect(page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app")).toBeVisible();
  await expect(warning).toContainText("src/Missing.vue");
  state = "ready";
  await warning.getByRole("button", { name: "Recheck setup" }).click();
  await expect(warning).toHaveCount(0);
  const readsBefore = reads;
  const initialLoads = launch.getPreviewLoadCount();

  // The Dashboard's code is held, so the Preview click replaces its navigation and the route never
  // leaves Preview, as a quick Dashboard and Preview round trip does on a busy machine.
  const appOrigin = new URL(BASE_URL).origin;
  const dashboardCode = Promise.withResolvers<void>();
  await page.route((url) => url.origin === appOrigin && url.pathname.endsWith(".js"), async (route) => {
    await dashboardCode.promise;
    await route.continue().catch(() => undefined);
  });
  const dashboardTab = page.getByRole("tab", { name: "Dashboard", exact: true });
  const previewTab = page.getByRole("tab", { name: "Preview", exact: true });
  try {
    state = "attention";
    await dashboardTab.click();
    await previewTab.click();
    await expect(warning).toContainText("src/Missing.vue");
    expect(reads).toBe(readsBefore + 1);
  } finally {
    dashboardCode.resolve();
  }
  await expect(previewTab).toHaveAttribute("aria-selected", "true");
  await expect(dashboardTab).toHaveAttribute("aria-selected", "false");
  expect(new URL(page.url()).pathname).toBe(DEVELOPMENT_PATH);
  expect(launch.getPreviewLoadCount()).toBe(initialLoads);
  expect(reads).toBe(readsBefore + 1);
});

test("@preview-setup-warning retains reload when launch settings have no usable target", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  const launch = await mockLaunchSession(page, {
    initialLaunchStatus: idleLaunchStatusPayload([])
  });
  await page.route("**/vibe64/onboarding?*", async (route) => {
    await fulfillJson(route, { ok: false, error: "Genesis setup could not be read." });
  });
  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
  await expect(page.locator(".project-preview__warning")).toBeVisible();
  await expect(page.getByLabel("Preview URL", { exact: true })).toHaveCount(0);
  const reads = launch.getLaunchStatusRequestCount();
  await page.getByRole("button", { name: "Refresh output status", exact: true }).click();
  await expect.poll(() => launch.getLaunchStatusRequestCount()).toBeGreaterThan(reads);
  expect(launch.getLaunchStartPayloads()).toHaveLength(0);
  await expect(page.locator(".vibe64-launch-controls__preview-frame")).toHaveCount(0);
});

test("@preview-identity switches between real app identities and Guest without restarting", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  const launchSession = await mockLaunchSession(page, {
    previewIdentity: previewIdentityCapability(),
    previewIdentityExchange: (selection) => ({
      identity: selection.mode === "guest"
        ? null
        : {
            email: selection.selector?.type === "email" ? selection.selector.value : "",
            login: selection.selector?.type === "login" ? selection.selector.value : "",
            selector: selection.selector,
            userId: selection.name === "admin" ? "app-user-admin" : "app-user-custom",
            username: selection.name === "admin" ? "Ada App" : "Kim App"
          },
      ok: true
    }),
    // The first exchange answers once the test has seen the preview opening as its identity.
    holdPreviewIdentityExchanges: true
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  const identityButton = page.getByRole("button", {
    name: /Previewing as|Switching preview identity/u
  });
  await expect(page.locator(".vibe64-launch-controls__preview-overlay")).toContainText(
    "Opening preview as"
  );
  launchSession.openPreviewIdentityExchanges();
  await expect(identityButton).toHaveAttribute(
    "aria-label",
    "Previewing as admin — ada@example.com"
  );
  await expect(page.locator(".vibe64-launch-controls__preview-overlay")).toHaveCount(0);

  await identityButton.click();
  await page.locator(".vibe64-launch-controls__identity-menu")
    .getByText("Guest", { exact: true })
    .click();
  await expect(identityButton).toHaveAttribute("aria-label", "Previewing as Guest");

  await identityButton.click();
  await page.locator(".vibe64-launch-controls__identity-menu")
    .getByText("worker", { exact: true })
    .click();
  await expect(identityButton).toHaveAttribute(
    "aria-label",
    "Previewing as worker — kim"
  );

  await page.reload();
  await expect(identityButton).toHaveAttribute(
    "aria-label",
    "Previewing as admin — ada@example.com"
  );
  await identityButton.click();
  const identityMenu = page.locator(".vibe64-launch-controls__identity-menu");
  await expect(identityMenu.getByText("Login name: kim", { exact: true })).toBeVisible();
  await identityMenu.getByText("worker", { exact: true }).click();
  await expect(identityButton).toHaveAttribute(
    "aria-label",
    "Previewing as worker — kim"
  );

  expect(launchSession.getPreviewIdentitySelections()).toEqual([
    {
      displayName: "admin",
      mode: "identity",
      name: "admin",
      selector: {
        type: "email",
        value: "ada@example.com"
      }
    },
    {
      mode: "guest"
    },
    {
      displayName: "worker",
      mode: "identity",
      name: "worker",
      selector: {
        type: "login",
        value: "kim"
      }
    },
    {
      displayName: "admin",
      mode: "identity",
      name: "admin",
      selector: {
        type: "email",
        value: "ada@example.com"
      }
    },
    {
      displayName: "worker",
      mode: "identity",
      name: "worker",
      selector: {
        type: "login",
        value: "kim"
      }
    }
  ]);
  expect(launchSession.getLaunchStartPayloads()).toHaveLength(0);
});

for (const width of [390, 1440]) {
  test(`@preview-identity exposes exact app errors and remains recoverable at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({
      height: 844,
      width
    });
    await mockLaunchTerminalSocket(page);
    const aiTaskStarts: Record<string, unknown>[] = [];
    const launchSession = await mockLaunchSession(page, {
      aiTaskStarts,
      previewIdentity: previewIdentityCapability(),
      previewIdentityExchange: (selection) => {
        if (selection.selector?.value === "missing@example.com") {
          return {
            code: "auth_user_not_found",
            error: "User not found.",
            ok: false,
            signedOut: true,
            status: 404
          };
        }
        return {
          identity: {
            email: selection.selector?.type === "email" ? selection.selector.value : "",
            selector: selection.selector,
            userId: "app-user-admin",
            username: "Ada App"
          },
          ok: true
        };
      }
    });

    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
    const chatToggle = width === 390 ? "Show project" : "Collapse chat";
    await page.getByRole("button", { name: chatToggle, exact: true }).click();
    const chat = page.getByRole("region", { name: "Session chat", exact: true });
    const project = page.getByRole("region", { name: "Project", exact: true });
    await expect(chat).toBeHidden();
    await expect(project).toBeVisible();
    if (width === 390) {
      await page.getByRole("button", { name: "Show preview controls" }).click();
    }

    const identityButton = page.getByRole("button", {
      name: "Previewing as admin — ada@example.com"
    });
    await expect(identityButton).toBeVisible();
    await identityButton.click();
    await page.locator(".vibe64-launch-controls__identity-menu")
      .getByText("missing", { exact: true })
      .click();

    // A failed choice keeps the menu open: the identity button names the error, and the menu shows it with its fix.
    const failedIdentityButton = page.getByRole("button", {
      name: "Preview identity failed: User not found."
    });
    await expect(failedIdentityButton).toBeVisible();

    // A host may keep the selected conversation in the address's query, so
    // the address the page had before the fix started is what must not change.
    const developmentUrl = page.url();
    expect(new URL(developmentUrl).pathname).toBe(DEVELOPMENT_PATH);
    const identityMenu = page.locator(".vibe64-launch-controls__identity-menu");
    await expect(identityMenu.getByText("User not found.", { exact: true })).toBeVisible();
    await identityMenu
      .getByRole("button", {
        name: "Fix it with AI",
        exact: true
      })
      .click();

    // The failed identity is all the sign-in fix needs from this page; ai-task-kinds.spec.ts runs the task.
    await expect.poll(() => aiTaskStarts).toEqual([{
      kind: "preview-identity",
      input: {
        error: "User not found.",
        identity: expect.objectContaining({ name: "missing", type: "email", value: "missing@example.com" })
      }
    }]);
    await expect(page).toHaveURL(developmentUrl);
    await page.screenshot({
      path: testInfo.outputPath(`preview-identity-recovery-${width}.png`),
      animations: "disabled"
    });

    // Still open after the fix is asked for: another identity is chosen there, and the menu closes once it works.
    await expect(identityMenu).toBeVisible();
    await identityMenu
      .getByText("admin", { exact: true })
      .click();
    await expect(identityMenu).toBeHidden();
    await expect(page.getByRole("button", {
      name: "Previewing as admin — ada@example.com"
    })).toBeVisible();

    expect(launchSession.getLaunchStartPayloads()).toHaveLength(0);
  });
}

// These upload checks read the animated progress bar. Under reduced motion, which the browser tests ask for, an upload
// of unknown size shows a stationary bar instead; "reduced motion keeps unknown upload progress stationary" checks it.
function showUploadMotion(page: Page) {
  return page.emulateMedia({ reducedMotion: "no-preference" });
}

test("@preview-lifecycle attaches multiple visible preview frames and stops each shared tab stream", async ({ page }) => {
  await showUploadMotion(page);
  await page.addInitScript(() => {
    (window as typeof window & { __vibe64PreviewCaptureCalls?: number }).__vibe64PreviewCaptureCalls = 0;
    (window as typeof window & { __vibe64PreviewCaptureTracks?: MediaStreamTrack[] }).__vibe64PreviewCaptureTracks = [];
    Object.defineProperty(navigator.mediaDevices, "getDisplayMedia", {
      configurable: true,
      value: async () => {
        (window as typeof window & { __vibe64PreviewCaptureCalls?: number }).__vibe64PreviewCaptureCalls =
          Number((window as typeof window & { __vibe64PreviewCaptureCalls?: number }).__vibe64PreviewCaptureCalls || 0) + 1;
        const canvas = document.createElement("canvas");
        canvas.height = window.innerHeight;
        canvas.width = window.innerWidth;
        const context = canvas.getContext("2d");
        const captureStream = canvas.captureStream(30);
        const track = captureStream.getVideoTracks()[0];
        (window as typeof window & { __vibe64PreviewCaptureTracks?: MediaStreamTrack[] })
          .__vibe64PreviewCaptureTracks?.push(track);
        let frame = 0;
        const paintFrame = () => {
          if (track.readyState === "ended") {
            return;
          }
          if (context) {
            context.fillStyle = frame % 2 === 0 ? "#102030" : "#102031";
            context.fillRect(0, 0, canvas.width, canvas.height);
          }
          frame += 1;
          window.requestAnimationFrame(paintFrame);
        };
        paintFrame();
        return captureStream;
      }
    });
  });
  await mockLaunchTerminalSocket(page);
  // The preview page and each upload answer once the test has seen them pending.
  const launchSession = await mockLaunchSession(page, {
    holdAttachmentUploads: true,
    holdPreviewResponses: true
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`, {
    waitUntil: "domcontentloaded"
  });

  const previewFrame = page.locator(".vibe64-launch-controls__preview-frame");
  const composerActions = page.locator(".studio-autopilot__composer-actions");
  const captureButton = page.getByRole("button", {
    name: "Attach visible preview"
  });
  await expect(
    page.locator(".vibe64-launch-controls__toolbar").getByRole("button", {
      name: "Attach visible preview"
    })
  ).toHaveCount(0);
  await expect(page.locator(".vibe64-launch-controls__preview-overlay")).toBeVisible();
  await expect(captureButton).toHaveCount(0);
  launchSession.openPreviewResponses();
  await expect(page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app"))
    .toBeVisible();
  await composerActions.getByRole("button", { name: "Add to message", exact: true }).click();
  await expect(captureButton).toBeVisible();

  await captureButton.click();
  await expect(page.locator(".assistant-attachment-queue__item")).toHaveCount(1);
  await expect(page.getByRole("progressbar", {
    name: /Upload progress for vibe64-preview-/u
  })).toHaveCount(1);
  launchSession.releaseAttachmentUpload();
  launchSession.releaseAttachmentUpload();
  await captureButton.click();
  await expect(page.locator(".assistant-attachment-queue__item")).toHaveCount(2);
  await expect(page.locator(".assistant-attachment-queue__item--ready")).toHaveCount(2);
  expect(launchSession.getAttachmentUploads()).toHaveLength(2);
  expect(launchSession.getAttachmentUploads().every((upload) => (
    upload.contentType === "image/png" &&
    /^vibe64-preview-.*\.png$/u.test(upload.fileName) &&
    upload.bytes.length > 0
  ))).toBe(true);
  expect(await page.evaluate(() => ({
    calls: Number((window as typeof window & { __vibe64PreviewCaptureCalls?: number }).__vibe64PreviewCaptureCalls || 0),
    trackStates: ((window as typeof window & { __vibe64PreviewCaptureTracks?: MediaStreamTrack[] })
      .__vibe64PreviewCaptureTracks || []).map((track) => track.readyState)
  }))).toEqual({
    calls: 2,
    trackStates: ["ended", "ended"]
  });

  await previewFrame.evaluate((frame) => {
    frame.style.transform = "translateX(-200vw)";
  });
  await expect(captureButton).toHaveCount(0);
  await previewFrame.evaluate((frame) => {
    frame.style.transform = "";
  });
  await expect(captureButton).toBeVisible();

  await page.getByRole("tab", {
    name: "Dashboard"
  }).click();
  await expect(captureButton).toHaveCount(0);
  await page.getByRole("tab", {
    name: "Preview"
  }).click();
  await composerActions.getByRole("button", { name: "Add to message", exact: true }).click();
  await expect(captureButton).toBeVisible();
});

test("@preview-lifecycle attaches isolated proxied-app console and network diagnostics", async ({ page }) => {
  await showUploadMotion(page);
  await mockLaunchTerminalSocket(page);
  // The upload answers once the test has seen it in progress.
  const launchSession = await mockLaunchSession(page, {
    holdAttachmentUploads: true
  });
  await page.route("http://127.0.0.1:49000/api/diagnostics", async (route) => {
    await route.fulfill({
      body: JSON.stringify({
        message: "validation failed"
      }),
      contentType: "application/json",
      headers: {
        "x-preview-diagnostic": "captured"
      },
      status: 422
    });
  });
  await page.route("http://127.0.0.1:49000/assets/routine-resource.svg*", async (route) => {
    await route.fulfill({
      body: "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"1\" height=\"1\"/>",
      contentType: "image/svg+xml",
      status: 200
    });
  });
  await page.route("http://127.0.0.1:49000/assets/missing-resource.svg", async (route) => {
    await route.fulfill({
      body: "not found",
      contentType: "text/plain",
      status: 404
    });
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
  await expect(page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app"))
    .toBeVisible();
  await page.evaluate(() => {
    console.error("studio-console-must-not-be-attached");
  });
  await page.frameLocator(".vibe64-launch-controls__preview-frame").locator("body").evaluate(async () => {
    console.log("proxied-console-log", {
      answer: 42
    });
    console.error("proxied-console-error");
    const response = await fetch("/api/diagnostics", {
      body: JSON.stringify({
        accountId: 7
      }),
      headers: {
        "content-type": "application/json"
      },
      method: "POST"
    });
    await response.text();
    const loadImage = (src: string) => new Promise<void>((resolve) => {
      const image = document.createElement("img");
      image.addEventListener("error", () => {
        image.remove();
        resolve();
      }, { once: true });
      image.addEventListener("load", () => {
        image.remove();
        resolve();
      }, { once: true });
      image.src = src;
      document.body.append(image);
    });
    await Promise.all(Array.from({ length: 275 }, (_, index) => (
      loadImage(`/assets/routine-resource.svg?index=${index}`)
    )));
    // The bridge counts resources from a PerformanceObserver, whose entries arrive in a later task. An observer made
    // after the bridge's gets each delivery after it, so once this one has the last image, the bridge has them all.
    const lastImageObserved = new Promise<void>((resolve) => {
      new PerformanceObserver((list, observer) => {
        if (list.getEntries().some((entry) => entry.name.endsWith("/assets/missing-resource.svg"))) {
          observer.disconnect();
          resolve();
        }
      }).observe({ type: "resource" });
    });
    await loadImage("/assets/missing-resource.svg");
    await lastImageObserved;
  });

  await page.getByRole("button", { name: "Add to message", exact: true }).click();
  const attachDiagnostics = page.getByRole("button", { name: "Attach console & network" });
  await expect(attachDiagnostics).toBeVisible();
  await attachDiagnostics.click();
  await expect(page.locator(".assistant-attachment-queue__item")).toHaveCount(1);
  const diagnosticsRow = page.locator(".assistant-attachment-queue__item", {
    hasText: "vibe64-preview-diagnostics-"
  });
  await expect(diagnosticsRow).toContainText("Uploading");
  await expect(diagnosticsRow.getByRole("progressbar", {
    name: /Upload progress for vibe64-preview-diagnostics-/u
  })).toBeVisible();
  launchSession.releaseAttachmentUpload();
  await expect(page.locator(".assistant-attachment-queue__item--ready")).toHaveCount(1);
  await expect.poll(() => launchSession.getAttachmentUploads().length).toBe(1);

  const [upload] = launchSession.getAttachmentUploads();
  const diagnostics = upload.bytes.toString("utf8");
  expect(upload.contentType).toBe("text/plain");
  expect(upload.fileName).toMatch(/^vibe64-preview-diagnostics-.*\.log$/u);
  expect(diagnostics).toContain("## Console");
  expect(diagnostics).toContain("proxied-console-log {\"answer\":42}");
  expect(diagnostics).toContain("proxied-console-error");
  expect(diagnostics).toContain("## Network");
  expect(diagnostics).toContain("POST http://127.0.0.1:4103/api/diagnostics");
  expect(diagnostics).toContain("422");
  expect(diagnostics).toContain("{\"accountId\":7}");
  expect(diagnostics).toContain("{\"message\":\"validation failed\"}");
  expect(diagnostics).toContain("GET http://127.0.0.1:4103/assets/missing-resource.svg");
  expect(diagnostics).toContain("Resource failed to load");
  expect(diagnostics).not.toContain("routine-resource.svg");
  const suppressedResourceCount = diagnostics.match(/Routine passive resource entries omitted: (\d+)/u);
  expect(Number(suppressedResourceCount?.[1] || 0)).toBeGreaterThanOrEqual(275);
  expect(diagnostics).not.toContain("studio-console-must-not-be-attached");
  expect(diagnostics).not.toContain("VIBE64_SESSION_DEBUG");
  expect(diagnostics).not.toContain("vibe64_preview_token");
});

for (const viewportWidth of [390, 960, 1600]) {
  test(`@preview-lifecycle attachment queue exposes progress and retries one failed multipart upload at ${viewportWidth}px`, async ({ page }) => {
    await showUploadMotion(page);
    await page.setViewportSize({
      height: viewportWidth === 390 ? 844 : 900,
      width: viewportWidth
    });
    await mockLaunchTerminalSocket(page);
    const launchSession = await mockLaunchSession(page, {
      attachmentUploadOutcomes: ["failure", "success"],
      // Each upload answers when the test releases it, so its Uploading state lasts until the test has seen it.
      holdAttachmentUploads: true,
      realChat: true
    });

    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

    const fileName = `retry-note-${viewportWidth}.txt`;
    const fileContents = `retry this multipart upload at ${viewportWidth}px`;
    await page.getByLabel("Message AI assistant").fill("Use the attached note.");
    const sendMessage = page.getByRole("button", {
      name: "Send message"
    });
    await page.getByRole("button", { name: "Add to message", exact: true }).click();
    const attachFiles = page.getByRole("button", {
      name: "Attach files"
    });
    await expect(attachFiles).toBeEnabled();
    const fileChooserPromise = page.waitForEvent("filechooser");
    await attachFiles.click();
    const fileChooser = await fileChooserPromise;
    await fileChooser.setFiles({
      buffer: Buffer.from(fileContents, "utf8"),
      mimeType: "text/plain",
      name: fileName
    });

    const queue = page.getByRole("region", {
      name: "Message attachments"
    });
    const row = queue.locator(".assistant-attachment-queue__item", {
      hasText: fileName
    });
    await expect(row).toContainText("Uploading");
    await expect(row.getByRole("progressbar", {
      name: `Upload progress for ${fileName}`
    })).toBeVisible();
    await expect(row.getByRole("button", {
      name: `Cancel ${fileName}`
    })).toBeVisible();
    await expect(sendMessage).toBeDisabled();
    launchSession.releaseAttachmentUpload();

    await expect(row).toContainText("Upload failed");
    await expect(queue).not.toHaveAttribute("aria-busy", "true");
    await expect(sendMessage).toBeDisabled();
    await row.getByRole("button", {
      name: `Retry ${fileName}`
    }).click();

    await expect(row).toContainText("Uploading");
    launchSession.releaseAttachmentUpload();
    await expect(row).toContainText("Ready");
    await expect(sendMessage).toBeEnabled();
    await expect.poll(() => launchSession.getAttachmentUploads().length).toBe(2);
    await expect.poll(() => page.evaluate(() => (
      document.documentElement.scrollWidth <= window.innerWidth
    ))).toBe(true);
    const rowBounds = await row.boundingBox();
    expect(rowBounds).not.toBeNull();
    expect(Number(rowBounds?.x || 0)).toBeGreaterThanOrEqual(0);
    expect(Number(rowBounds?.x || 0) + Number(rowBounds?.width || 0)).toBeLessThanOrEqual(viewportWidth + 1);
    expect(launchSession.getAttachmentUploads().map((upload) => ({
      content: upload.bytes.toString("utf8"),
      contentType: upload.contentType,
      fileName: upload.fileName
    }))).toEqual([
      {
        content: fileContents,
        contentType: "text/plain",
        fileName
      },
      {
        content: fileContents,
        contentType: "text/plain",
        fileName
      }
    ]);
  });
}

test("@preview-lifecycle reduced motion keeps unknown upload progress stationary", async ({ page }) => {
  await page.setViewportSize({ height: 844, width: 390 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    const originalAddEventListener = XMLHttpRequestUpload.prototype.addEventListener;
    XMLHttpRequestUpload.prototype.addEventListener = function addEventListenerWithoutUploadProgress(
      type,
      listener,
      options
    ) {
      if (type === "progress") {
        return;
      }
      return originalAddEventListener.call(this, type, listener, options);
    };
  });
  await mockLaunchTerminalSocket(page);
  // The upload answers once the test has measured it in progress.
  const launchSession = await mockLaunchSession(page, {
    holdAttachmentUploads: true
  });
  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  const fileName = "reduced-motion-upload.bin";
  await page.getByRole("button", { name: "Add to message", exact: true }).click();
  const chooserPromise = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Attach files" }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles({
    buffer: Buffer.alloc(128 * 1024, 0x63),
    mimeType: "application/octet-stream",
    name: fileName
  });

  const row = page.locator(".assistant-attachment-queue__item", {
    hasText: fileName
  });
  const progress = row.getByRole("progressbar", {
    name: `Upload progress for ${fileName}`
  });
  await expect(row).toContainText("Uploading");
  await expect(row).toContainText("0 B / 128.0 KB");
  await expect(progress).toHaveCount(0);
  await expect(row.locator(".assistant-attachment-queue__progress--stationary")).toBeVisible();
  const activeHeight = Number((await row.boundingBox())?.height || 0);

  launchSession.releaseAttachmentUpload();
  await expect(row).toContainText("Ready");
  const readyHeight = Number((await row.boundingBox())?.height || 0);
  expect(Math.abs(activeHeight - readyHeight)).toBeLessThanOrEqual(6);
});

test("@preview-lifecycle Temporary AI keeps its shared upload queue across task switches on mobile", async ({ page }) => {
  await page.setViewportSize({ height: 844, width: 390 });
  await mockLaunchTerminalSocket(page);
  // The upload answers once the test has switched tasks and back with it in progress.
  const launchSession = await mockLaunchSession(page, {
    holdAttachmentUploads: true,
    realChat: true,
    temporaryCreates: []
  });
  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
  // Temporary AI is the header's first action, so it stays inline on a phone.
  await page.getByRole("button", { name: /^Open temporary AI/ }).click();

  const workspace = page.getByRole("region", { name: "Temporary AI workspace" });
  const navigation = workspace.getByRole("navigation", {
    name: "Main and temporary conversations"
  });
  await workspace.getByLabel("Message temporary AI").fill("Inspect the attached file.");
  const send = workspace.getByRole("button", { name: "Send message", exact: true });
  const fileName = "temporary-ai-progress.bin";
  const fileContents = Buffer.alloc(256 * 1024, 0x62);
  const chooserPromise = page.waitForEvent("filechooser");
  await workspace.getByRole("button", { name: "Attach files" }).click();
  const chooser = await chooserPromise;
  await chooser.setFiles({
    buffer: fileContents,
    mimeType: "application/octet-stream",
    name: fileName
  });

  const queue = workspace.getByRole("region", { name: "Message attachments" });
  const row = queue.locator(".assistant-attachment-queue__item", { hasText: fileName });
  await expect(row).toContainText("Uploading");
  await expect(send).toBeDisabled();

  await navigation.getByRole("button", {
    name: "New temporary AI task",
    exact: true
  }).click();
  await navigation.getByRole("button", { name: "Temporary 1", exact: true }).click();
  await expect(row).toBeVisible();
  launchSession.releaseAttachmentUpload();
  await expect(row).toContainText("Ready");
  await expect(send).toBeEnabled();

  const rowBounds = await row.boundingBox();
  expect(rowBounds).not.toBeNull();
  expect(Number(rowBounds?.x || 0) + Number(rowBounds?.width || 0)).toBeLessThanOrEqual(391);
  await navigation.getByRole("button", { name: "Close Temporary 1", exact: true }).click();
  await expect(navigation.getByRole("button", { name: "Temporary 1", exact: true })).toHaveCount(0);
  // The closed chat keeps its completed upload with its saved draft.
  expect(launchSession.getAttachmentDeletes()).toEqual([]);
});

for (const width of [390, 720, 768, 1280]) {
  test(`@mobile-navigation AI Terminal has a non-destructive way out at ${width}px`, async ({ page }, testInfo) => {
    page.setDefaultTimeout(10_000);
    await page.setViewportSize({ width, height: 844 });
    await mockLaunchTerminalSocket(page);
    await mockLaunchSession(page, { session: sessionPayload({
      agentTerminal: { commandPreview: "codex", id: "server-agent-terminal", status: "running" }
    }) });
    const deletes: string[] = [];
    page.on("request", (request) => { if (request.method() === "DELETE") deletes.push(request.url()); });
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/ai-terminal?session=${SESSION_ID}&chat=main`);
    if (width <= 720) {
      const dialog = page.getByRole("dialog", { name: "Codex terminal" });
      await expect(dialog).toBeVisible();
      const exit = dialog.getByRole("button", { name: "Exit full screen", exact: true });
      await expect(exit).toBeInViewport();
      await page.screenshot({ path: testInfo.outputPath("terminal-fullscreen.png") });
      await exit.click();
      await expect(dialog).toHaveCount(0);
      await expect.poll(() => page.locator("#app").evaluate((element) => element.inert)).toBe(false);
      await expect(page.getByRole("region", { name: "Codex terminal" })).toBeVisible();
      const fullScreen = page.getByRole("button", { name: "Full screen", exact: true });
      await fullScreen.click();
      await expect(dialog).toBeVisible();
      await exit.click();
      expect(deletes).toEqual([]);
    }
    if (width <= 760) {
      await page.locator(".v-select").filter({ has: page.getByRole("combobox", { name: "Dashboard section" }) }).click();
      await page.getByRole("combobox", { name: "Dashboard section" }).press("Home");
      await openMenu(page).getByRole("option", { name: "Dev Env", exact: true }).click();
    } else {
      await page.getByRole("navigation", { name: "Dashboard sections" }).getByRole("link", { name: "Dev Env", exact: true }).click();
    }
    await expect(page).toHaveURL(new RegExp(`${DASHBOARD_PATH}/env(?:\\?|$)`));
    await page.screenshot({ path: testInfo.outputPath("dashboard-restored.png") });
    expect(deletes).toEqual([]);
  });
}

for (const route of ["session", "repository", "changes", "files", "database", "system", "settings", "env", "integrations", "access", "history", "health", "issues", "pull-requests"]) {
  test(`@mobile-navigation direct ${route} page has a usable dashboard exit`, async ({ page }) => {
    page.setDefaultTimeout(10_000);
    await page.setViewportSize({ width: 390, height: 844 });
    await mockLaunchTerminalSocket(page);
    await mockLaunchSession(page, route === "files" ? { sourceEditorFiles: { "example.txt": "Navigation fixture." } } : {});
    if (route === "files") await page.route("**/sessions/*/files", (request) => fulfillJson(request, {
      ok: true, areas: ["repo", "drop-zone", "session"]
    }));
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/${route}?session=${SESSION_ID}&chat=main`);
    await expect(page.getByRole("button", { name: /^Show (project|chat)$/ })).toBeVisible();
    const showProject = page.getByRole("button", { name: "Show project", exact: true });
    if (await showProject.isVisible()) await showProject.click();
    // The top bar has no Up arrow on any Dashboard page.
    await expect(page.locator("[data-testid=jskit-shell-back]")).toHaveCount(0);
    if (["changes", "files", "database", "system", "issues", "pull-requests"].includes(route)) {
      const dashboard = page.getByRole("button", { name: "Dashboard", exact: true })
        .or(page.getByRole("link", { name: "Dashboard", exact: true }));
      await expect(dashboard).toBeInViewport();
      await dashboard.click();
      await expect(page).toHaveURL(new RegExp(`${DASHBOARD_PATH}/env(?:\\?|$)`));
    }
    await page.locator(".v-select").filter({ has: page.getByRole("combobox", { name: "Dashboard section" }) }).click();
    await page.getByRole("combobox", { name: "Dashboard section" }).press("Home");
    await openMenu(page).getByRole("option", { name: route === "settings" ? "Dev Env" : "Project settings", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`${DASHBOARD_PATH}/${route === "settings" ? "env" : "settings"}(?:\\?|$)`));
  });
}

test("@temporary-model a temporary chat exposes the shared picker and retains Senior after Apply", async ({ page }, testInfo) => {
  page.setDefaultTimeout(10_000);
  await page.setViewportSize({ width: 390, height: 844 });
  await mockLaunchTerminalSocket(page);
  const catalog = assistantCatalogPayload({ includeOpenCode: true });
  const codex = sessionPayload().assistantSelection;
  const previous = { ...codex, engineId: "opencode", agentId: "build", modelProviderId: "zai-coding-plan", modelId: "glm-5.3", variantId: "high" };
  await mockLaunchSession(page, { assistantCatalog: catalog });
  const record = { conversationId: "chat-model", state: "open", title: "Check the schema", status: "completed", messages: [],
    assistantSelection: previous, agentSettings: { model: previous.modelId, thinking: "high" },
    routingMetadata: { assistant_routing: JSON.stringify({ mode: "senior", autoSave: false }) },
    purposes: { senior: { available: true, effectiveSelection: previous } } };
  const selections: any[] = [];
  await page.route("**/temporary-conversations", (route) => fulfillJson(route, { ok: true, conversations: [record] }));
  await page.route("**/temporary-conversations/chat-model", async (route) => {
    if (route.request().method() === "PATCH") {
      const input = route.request().postDataJSON();
      if (input.assistantRouting) {
        selections.push(input.assistantRouting);
        record.routingMetadata.assistant_routing = JSON.stringify({ ...input.assistantRouting, mode: "senior", autoSave: false });
        record.purposes.senior.effectiveSelection = input.assistantRouting.override;
      }
    }
    await fulfillJson(route, { ok: true, ...record });
  });
  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}?session=${SESSION_ID}&chat=main`);
  // Temporary AI is the header's first action, so it stays inline on a phone.
  await page.getByRole("button", { name: /^Open temporary AI/ }).click();
  const workspace = page.getByRole("region", { name: "Temporary AI workspace" });
  await workspace.getByRole("button", { name: "Check the schema", exact: true }).click();
  await workspace.getByRole("button", { name: /^Chat mode/ }).click();
  // A person's own chat offers every mode; Custom opens the shared picker.
  await page.getByRole("button", { name: /^Custom/ }).click();
  const dialog = page.getByRole("dialog", { name: "Custom AI" });
  await expect(dialog).toBeVisible();
  await dialog.locator(".v-select").filter({ has: page.getByRole("combobox", { name: "Orchestrator", exact: true }) }).click();
  await openMenu(page).getByRole("option", { name: "Codex", exact: true }).click();
  await dialog.getByRole("combobox", { name: "Model", exact: true }).fill("GPT");
  await openMenu(page).getByRole("option", { name: /GPT-5.6 Sol/ }).click();
  await dialog.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  expect(selections).toHaveLength(1);
  expect(selections[0].override.engineId).toBe("codex");
  await expect(workspace.getByRole("button", { name: /^Chat mode: Senior.*Codex/ })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("temporary-model-changed.png") });
});

test("@session-toolbar gives names and Save room first, then overflows the lowest-priority actions", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await mockLaunchTerminalSocket(page);
  const sessions = ["#60 Booking validation", "#61 Invoice totals"].map((sessionName, index) =>
    sessionPayload({ sessionName, sessionId: index ? `toolbar-${index}` : SESSION_ID }));
  await mockLaunchSession(page, { session: sessions[0], sessionList: sessions });
  await page.route("**/sessions/*/work", (route) => fulfillJson(route, {
    ok: true, checkedAt: new Date().toISOString(), unsaved: true, updateAvailable: true
  }));
  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}?session=${SESSION_ID}&chat=main`);
  const separator = page.getByRole("separator", { name: "Resize chat" });
  await separator.focus();
  await separator.press("End");
  const header = page.locator(".studio-autopilot__session-header:visible");
  const save = header.locator("[data-vibe64-guide=save]");
  const inline = () => header.locator("[data-vibe64-header-action]").evaluateAll((elements) =>
    elements.filter((element) => element.getClientRects().length > 0).map((element) => element.getAttribute("data-vibe64-header-action")));
  const priority = ["temporary-ai", "renew", "pin", "pull-request", "prepare-workspace"];
  await expect(save).toBeVisible();
  await expect.poll(async () => (await inline()).length).toBeGreaterThan(1);
  await header.screenshot({ path: testInfo.outputPath("toolbar-roomy.png") });
  const roomy = await inline();
  let previous = roomy;
  for (let i = 0; i < 40 && previous.length > 0; i += 1) {
    await separator.press("ArrowLeft");
    await expect(save).toBeVisible();
    const current = await inline();
    // Inline actions are always the highest-priority available ones, in order.
    expect(priority.filter((id) => current.includes(id))).toEqual(current);
    expect(current.length).toBeLessThanOrEqual(previous.length);
    expect(previous.slice(0, current.length)).toEqual(current);
    if (current.length < previous.length) await expect(header.locator("[data-vibe64-session-actions]")).toBeVisible();
    previous = current;
  }
  expect(previous.length).toBeLessThan(roomy.length);
  expect(await header.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await header.screenshot({ path: testInfo.outputPath("toolbar-crowded.png") });
  await separator.press("End");
  await expect.poll(inline).toEqual(roomy);
});

for (const status of ["required", "failed"]) {
  test(`@preparation-notice ${status} preparation has the appropriate presentation`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 600, height: 844 });
    await mockLaunchTerminalSocket(page);
    const session = { ...sessionPayload(), workspaceSetup: { status, updatedAt: "2026-09-29T07:00:00Z",
      transcript: "Previous setup output.",
      diagnostic: status === "required" ? "Install updated project dependencies." : "npm install failed." } };
    await mockLaunchSession(page, { session });
    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}?session=${SESSION_ID}&chat=main`);
    const notice = page.locator(".vibe64-temporary-action-terminal:visible").filter({ hasText: /Workspace preparation/ });
    await expect(notice).toBeVisible();
    if (status === "required") {
      await expect(notice).not.toHaveClass(/--error/);
      await expect(notice.getByRole("button", { name: "Prepare workspace", exact: true })).toBeEnabled();
      await expect(notice.getByText("Workspace preparation needs attention", { exact: true })).toHaveCount(0);
      await expect(notice.locator(".vibe64-terminal-surface__body")).toBeHidden();
      await expect(notice.getByText(session.workspaceSetup.diagnostic, { exact: true }).filter({ visible: true })).toHaveCount(1);
      await expect(notice.getByText(session.workspaceSetup.transcript, { exact: true })).toBeHidden();
    } else {
      await expect(notice).toHaveClass(/--error/);
      // The surface's own alert announces the failure once (c462e6d31); the line beside it only shows it.
      await expect(notice.getByRole("alert")).toHaveCount(1);
      await expect(notice.getByRole("alert")).toContainText(session.workspaceSetup.diagnostic);
      await expect(notice.locator(".vibe64-temporary-action-terminal__line")).toHaveText(session.workspaceSetup.diagnostic);
      await expect(notice.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
      await notice.getByRole("button", { name: "Show terminal error details", exact: true }).click();
      await expect(notice.getByText("Workspace preparation needs attention", { exact: true })).toBeVisible();
    }
    await notice.screenshot({ path: testInfo.outputPath(`preparation-${status}.png`) });
  });
}

// A refusal Vibe64 words for the person ends with what to do, so a phone shows all of it; a failure
// of several lines (a stack trace) shows its first three until Expand.
for (const [kind, diagnostic, cut] of [
  ["refusal", "Connected JSKIT: @jskit-ai/resource-runtime needs json-rest-api@3.3.3, found 3.3.2. npm installed it " +
    "without saving, but the copy still cannot reach a compatible version; align the versions in the connected repository or the application.", false],
  ["stack trace", ["TypeError: Cannot read properties of undefined (reading 'version')",
    ...Array.from({ length: 8 }, (_, index) => `    at step${index} (file:///srv/app/tooling/prepare.mjs:${index + 10}:7)`)].join("\n"), true]
] as const) {
  test(`@preparation-notice a failed preparation's ${kind} ${cut ? "shows three lines until Expand" : "reads whole"} on a phone`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockLaunchTerminalSocket(page);
    const session = { ...sessionPayload(), workspaceSetup: { status: "failed", updatedAt: "2026-09-29T07:00:00Z",
      transcript: "Previous setup output.", diagnostic } };
    await mockLaunchSession(page, { session });
    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}?session=${SESSION_ID}&chat=main`);
    const notice = page.locator(".vibe64-temporary-action-terminal:visible").filter({ hasText: /Workspace preparation/ });
    const line = notice.locator(".vibe64-temporary-action-terminal__line");
    await expect(line).toBeVisible();
    await notice.screenshot({ path: testInfo.outputPath(`preparation-${kind.replace(" ", "-")}.png`) });
    expect(await line.evaluate((element) => element.scrollHeight > element.clientHeight + 1)).toBe(cut);
  });
}

test("@preview-lifecycle Codex interactive terminal keeps one attachment queue and retries handoff", async ({ page }) => {
  await showUploadMotion(page);
  await page.setViewportSize({ height: 900, width: 960 });
  await mockLaunchTerminalSocket(page);
  const launchSession = await mockLaunchSession(page, {
    agentTerminalControlOutcomes: ["failure", "success"],
    attachmentUploadOutcomes: ["success", "failure"],
    // Each upload answers once the test has seen it in progress.
    holdAttachmentUploads: true,
    session: sessionPayload({
      agentTerminal: {
        commandPreview: "codex",
        id: "server-agent-terminal",
        status: "running"
      }
    })
  });
  await page.goto(`${BASE_URL}${DASHBOARD_PATH}/ai-terminal`);

  const terminalRoot = page.locator(".vibe64-codex-session");
  const terminal = page.getByRole("region", { name: "Codex terminal" });
  const terminalHost = terminal.locator(".vibe64-terminal-surface__host");
  await expect(terminal).toBeVisible();
  await expect(terminalHost).toBeVisible();
  await expect(terminal.getByRole("button", { name: "Expand" })).toHaveCount(0);
  await expect(terminal.getByRole("button", { name: "Collapse" })).toHaveCount(0);

  const firstFileName = "terminal-handoff.bin";
  const firstFileContents = "terminal attachment handoff";
  const attachFiles = terminal.getByRole("button", {
    name: "Attach files to Codex terminal"
  });
  await attachFiles.focus();
  await expect(attachFiles).toBeFocused();
  const chooserPromise = page.waitForEvent("filechooser");
  await attachFiles.press("Enter");
  const chooser = await chooserPromise;
  await chooser.setFiles({
    buffer: Buffer.from(firstFileContents, "utf8"),
    mimeType: "application/octet-stream",
    name: firstFileName
  });

  const queue = terminal.getByRole("region", { name: "Message attachments" });
  const row = queue.locator(".assistant-attachment-queue__item", {
    hasText: firstFileName
  });
  await expect(row).toBeVisible();
  await expect(row.getByRole("progressbar", {
    name: `Upload progress for ${firstFileName}`
  })).toBeVisible();
  await expect(terminalHost).toBeVisible();
  await expect(attachFiles).toBeVisible();
  await expect(row).toBeVisible();
  launchSession.releaseAttachmentUpload();

  await expect(row).toContainText("Sending failed");
  await expect(row).toContainText("The test terminal rejected the attachment path.");
  await row.getByRole("button", { name: `Retry ${firstFileName}` }).click();
  await expect(queue).toHaveCount(0);
  expect(launchSession.getAttachmentUploads()).toHaveLength(1);
  expect(launchSession.getAgentTerminalControlPayloads()).toEqual([
    {
      attachmentIds: ["attachment-1"],
      text: `[/tmp/vibe64-attachments/${firstFileName}] `
    },
    {
      attachmentIds: ["attachment-1"],
      text: `[/tmp/vibe64-attachments/${firstFileName}] `
    }
  ]);

  const secondFileName = "terminal-upload-failure.txt";
  await terminalRoot.evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["pending drop"], "pending-drop.txt", {
      type: "text/plain"
    }));
    element.dispatchEvent(new DragEvent("dragenter", {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer
    }));
  });
  const dropOverlay = terminal.locator(".vibe64-agent-terminal-drop-overlay");
  await expect(dropOverlay).toBeVisible();
  await expect(dropOverlay).toContainText("Drop temporary files for Codex");
  await expect(dropOverlay.locator(".vibe64-agent-terminal-drop-overlay__card"))
    .toHaveClass(/elevation-4/u);
  await terminalRoot.evaluate((element, fileName) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["fail this upload"], fileName, {
      type: "text/plain"
    }));
    element.dispatchEvent(new DragEvent("drop", {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer
    }));
  }, secondFileName);
  const failedRow = terminal.getByRole("region", { name: "Message attachments" })
    .locator(".assistant-attachment-queue__item", { hasText: secondFileName });
  await expect(terminalHost).toBeVisible();
  launchSession.releaseAttachmentUpload();
  await expect(failedRow).toContainText("Upload failed");
  await failedRow.getByRole("button", { name: `Remove ${secondFileName}` }).click();
  await expect(terminal.getByRole("region", { name: "Message attachments" })).toHaveCount(0);
  await expect(attachFiles).toBeVisible();
});

for (const viewportWidth of [390, 1600]) {
  test(`@preview-lifecycle Codex terminal picker stays accessible at ${viewportWidth}px`, async ({ page }) => {
    await page.setViewportSize({
      height: viewportWidth === 390 ? 844 : 900,
      width: viewportWidth
    });
    await mockLaunchTerminalSocket(page);
    // The upload answers once the test has checked the picker with it in progress.
    const launchSession = await mockLaunchSession(page, {
      holdAttachmentUploads: true,
      session: sessionPayload({
        agentTerminal: {
          commandPreview: "codex",
          id: "server-agent-terminal",
          status: "running"
        }
      })
    });
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/ai-terminal`);

    const terminal = page.getByRole(viewportWidth === 390 ? "dialog" : "region", {
      name: "Codex terminal"
    });
    const attachFiles = terminal.getByRole("button", {
      name: "Attach files to Codex terminal"
    });
    const fileName = `terminal-picker-${viewportWidth}.txt`;
    await expect(attachFiles).toBeVisible();
    await attachFiles.focus();
    await expect(attachFiles).toBeFocused();
    const chooserPromise = page.waitForEvent("filechooser");
    await attachFiles.press("Enter");
    const chooser = await chooserPromise;
    await chooser.setFiles({
      buffer: Buffer.from(`terminal picker ${viewportWidth}`, "utf8"),
      mimeType: "text/plain",
      name: fileName
    });

    const row = terminal.locator(".assistant-attachment-queue__item", {
      hasText: fileName
    });
    await expect(row).toBeVisible();
    const attachBounds = await attachFiles.boundingBox();
    expect(attachBounds).not.toBeNull();
    expect(Number(attachBounds?.height || 0)).toBeGreaterThanOrEqual(40);
    await expect(terminal.locator(".vibe64-terminal-surface__host")).toBeVisible();
    await expect(terminal.getByRole("button", { name: "Expand" })).toHaveCount(0);
    await expect(terminal.getByRole("button", { name: "Collapse" })).toHaveCount(0);
    await expect(attachFiles).toBeVisible();
    await expect.poll(() => page.evaluate(() => (
      document.documentElement.scrollWidth <= window.innerWidth
    ))).toBe(true);
    await expect.poll(() => launchSession.getAttachmentUploads().length).toBe(1);
    launchSession.releaseAttachmentUpload();
    await expect(terminal.getByRole("region", { name: "Message attachments" })).toHaveCount(0);
  });
}

test("@preview-lifecycle Codex terminal picker keeps a 48px coarse touch target", async ({ browser }) => {
  const context = await browser.newContext({
    hasTouch: true,
    viewport: { height: 844, width: 390 }
  });
  const page = await context.newPage();
  try {
    await mockLaunchTerminalSocket(page);
    await mockLaunchSession(page, {
      session: sessionPayload({
        agentTerminal: {
          commandPreview: "codex",
          id: "server-agent-terminal",
          status: "running"
        }
      })
    });
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/ai-terminal`);

    expect(await page.evaluate(() => window.matchMedia("(pointer: coarse)").matches)).toBe(true);
    const attachFiles = page.getByRole("dialog", { name: "Codex terminal" })
      .getByRole("button", { name: "Attach files to Codex terminal" });
    await expect(attachFiles).toBeVisible();
    const bounds = await touchTarget(attachFiles);
    expect(bounds.height).toBeGreaterThanOrEqual(48);
    expect(bounds.width).toBeGreaterThanOrEqual(48);
  } finally {
    await context.close();
  }
});

test("@preview-lifecycle interactive terminal is selected only by the session's immutable AI", async ({ page }) => {
  await page.setViewportSize({ height: 900, width: 1600 });
  await mockLaunchTerminalSocket(page);
  const baseSession = sessionPayload({
    agentTerminal: {
      commandPreview: "opencode attach",
      id: "server-agent-terminal",
      status: "running"
    }
  });
  await mockLaunchSession(page, {
    assistantCatalog: assistantCatalogPayload({ includeOpenCode: true }),
    session: {
      ...baseSession,
      agentSession: {
        ...baseSession.agentSession,
        providerId: "opencode",
        transportId: "opencode_server"
      },
      assistantSelection: {
        agentId: "build",
        catalogRevision: TEST_ASSISTANT_CATALOG_REVISION,
        engineId: "opencode",
        modelId: "glm-5.3",
        modelProviderId: "zai-coding-plan",
        variantId: "high"
      }
    }
  });

  await page.goto(`${BASE_URL}${DASHBOARD_PATH}/ai-terminal`);

  const openCodeTerminal = page.getByRole("region", { name: "OpenCode terminal" });
  await expect(openCodeTerminal).toBeVisible();
  await expect(openCodeTerminal.locator(".vibe64-terminal-surface__host")).toBeVisible();
  await expect(page.getByRole("region", { name: "Codex terminal" })).toHaveCount(0);
});

test("@preview-lifecycle temporary action output disappears only when completed while collapsed", async ({ page }) => {
  await page.setViewportSize({ height: 900, width: 1600 });
  await mockLaunchTerminalSocket(page);
  const session = sessionPayload();
  session.workspaceSetup = {
    currentLabel: "Installing dependencies",
    status: "running",
    transcript: "Preparing packages\nInstalling dependencies"
  };
  await mockLaunchSession(page, { session });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  const activity = page.locator(".studio-autopilot__activity");
  const summary = activity.locator(".vibe64-temporary-action-terminal__summary");
  await expect(summary).toBeVisible();
  await expect(activity.locator(".vibe64-temporary-action-terminal__line")).toContainText("Installing dependencies");
  expect(Number((await summary.boundingBox())?.height || 0)).toBeLessThan(64);
  await expect(activity.locator(".vibe64-terminal-surface__body")).toBeHidden();

  await activity.getByRole("button", { name: /Expand Preparing workspace/u }).click();
  const details = activity.locator(".vibe64-terminal-surface");
  await expect(details).toBeVisible();
  await expect(details).toContainText("Installing dependencies");

  session.workspaceSetup = {
    status: "succeeded",
    transcript: "Workspace preparation complete"
  };
  session.revision += 1;
  await page.getByRole("button", { name: "Reload chat" }).click();
  await expect(details).toBeVisible();
  await expect(details).toContainText("Workspace preparation complete");

  await details.getByRole("button", { name: "Dismiss" }).click();
  await expect(details).toHaveCount(0);
  await expect(summary).toHaveCount(0);

  session.workspaceSetup = {
    currentLabel: "Checking packages",
    status: "running",
    transcript: "Checking packages"
  };
  session.revision += 1;
  await page.getByRole("button", { name: "Reload chat" }).click();
  await expect(summary).toBeVisible();

  session.workspaceSetup = {
    status: "succeeded",
    transcript: "Workspace prepared"
  };
  session.revision += 1;
  await page.getByRole("button", { name: "Reload chat" }).click();
  await expect(summary).toHaveCount(0);
  await expect(details).toHaveCount(0);
});

test("@preview-lifecycle address bar navigates within the preview and goes back", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  await mockLaunchSession(page);

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  const previewFrame = page.locator(".vibe64-launch-controls__preview-frame");
  const address = page.getByLabel("Preview URL");
  await expect(previewFrame).toBeVisible();
  await expect(address).toHaveValue("/home");

  await address.fill("/jobs/42?tab=docs#files");
  await address.press("Enter");

  await expect(previewFrame).toHaveAttribute("src", /http:\/\/127\.0\.0\.1:49000\/jobs\/42\?tab=docs#files/u);
  await expect(address).toHaveValue("/jobs/42?tab=docs#files");

  await page.getByRole("button", {
    name: "Go back in preview"
  }).click();

  await expect(address).toHaveValue("/home");
});

test("@preview-lifecycle back button follows locations reported by the iframe", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  await mockLaunchSession(page);

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  const previewFrame = page.locator(".vibe64-launch-controls__preview-frame");
  const address = page.getByLabel("Preview URL");
  await expect(previewFrame).toBeVisible();
  await expect(address).toHaveValue("/home");

  const frameHandle = await previewFrame.elementHandle();
  const frame = await frameHandle?.contentFrame();
  expect(frame).not.toBeNull();

  await frame?.evaluate(() => {
    window.history.pushState({}, "", "/jobs/42?tab=docs#files");
  });
  await expect(address).toHaveValue("/jobs/42?tab=docs#files");

  await page.getByRole("button", {
    name: "Go back in preview"
  }).click();

  await expect(address).toHaveValue("/home");
});

test("embedded preview toolbar follows mobile project-pane visibility", async ({ page }) => {
  await page.setViewportSize({
    height: 800,
    width: 390
  });
  await mockLaunchTerminalSocket(page);
  await mockLaunchSession(page);

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
  await expect(page.locator(".studio-home-shell-heading")).toBeVisible();

  await expect(page.locator(".studio-home-shell-preview-toolbar-host")).toHaveCount(0);

  await page.locator(".studio-home-shell-chat-toggle").click();

  const toolbar = page.locator(".studio-home-shell-preview-toolbar-host .vibe64-launch-controls__toolbar");
  await expect(toolbar).toBeVisible();
  await expect(toolbar).toHaveClass(/vibe64-launch-controls__toolbar--mobile-collapsed/u);

  await toolbar.locator(".vibe64-launch-controls__mobile-expand").click();

  await expect(toolbar).toHaveClass(/vibe64-launch-controls__toolbar--mobile-expanded/u);
  await expect(page.getByLabel("Preview URL")).toBeVisible();

  const appBarBox = await page.getByTestId("jskit-shell-app-bar").boundingBox();
  const toolbarBox = await toolbar.boundingBox();
  const collapseBox = await toolbar.locator(".vibe64-launch-controls__mobile-collapse-button").boundingBox();
  const addressBox = await page.getByLabel("Preview URL").boundingBox();
  const actionsBox = await toolbar.locator(".vibe64-launch-controls__secondary-actions").boundingBox();
  expect(appBarBox).not.toBeNull();
  expect(toolbarBox).not.toBeNull();
  expect(collapseBox).not.toBeNull();
  expect(addressBox).not.toBeNull();
  expect(actionsBox).not.toBeNull();
  expect(toolbarBox?.y).toBeGreaterThanOrEqual((appBarBox?.y || 0) + (appBarBox?.height || 0) - 1);
  expect(collapseBox?.x).toBeLessThan(addressBox?.x || 0);
  expect(Math.abs(
    ((collapseBox?.y || 0) + (collapseBox?.height || 0) / 2) -
    ((addressBox?.y || 0) + (addressBox?.height || 0) / 2)
  )).toBeLessThan(3);
  expect(actionsBox?.y).toBeGreaterThan((addressBox?.y || 0) + (addressBox?.height || 0) - 2);
});

test("@preview-lifecycle loads launch targets from pathless session summaries", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  await mockLaunchSession(page, {
    session: sessionPayload(),
    sessionList: [sessionPayload({
      includeWorktreePaths: false
    })]
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  const previewFrame = page.locator(".vibe64-launch-controls__preview-frame");
  await expect(previewFrame).toBeVisible();
  await expect(previewFrame).toHaveAttribute("src", /http:\/\/127\.0\.0\.1:49000\/home/u);
  await expect(page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app")).toBeVisible();
});

for (const width of [1440, 390]) {
  for (const readinessFirst of [false, true]) {
    test(`@preview-race readiness ${readinessFirst ? "before" : "after"} a rejected start at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 1000 });
      await mockLaunchTerminalSocket(page);
      const session = { ...sessionPayload(), revision: 1 };
      const launch = await mockLaunchSession(page, {
        initialLaunchStatus: idleLaunchStatusPayload(launchStatusPayload().outputTargets),
        session
      });
      let releaseStart = () => {};
      const heldStart = new Promise<void>((resolve) => { releaseStart = resolve; });
      let startRequested = false;
      await page.route("**/output-runs", async (route) => {
        startRequested = true;
        await heldStart;
        await fulfillJson(route, {
          code: "vibe64_agent_write_mode_busy",
          error: "Another assistant operation is starting. Try again in a moment.",
          ok: false,
          retryable: true
        }, { status: 409 });
      });
      const rejectedStart = page.waitForResponse((response) => response.url().endsWith("/output-runs") && response.status() === 409);
      await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
      if (width < 600) {
        await page.getByRole("button", { name: "Show project" }).click();
      }
      await expect.poll(() => startRequested).toBe(true);
      const failure = page.locator("strong").filter({ hasText: "Preview could not be started" });
      if (!readinessFirst) {
        releaseStart();
        await expect(page.getByText("Waiting for the current workspace operation to finish. Preview will retry automatically.")).toBeVisible();
        await expect(failure).toHaveCount(0);
        await expect(page.getByText("Another assistant operation is starting. Try again in a moment.", { exact: true })).toHaveCount(0);
        await page.screenshot({ path: testInfo.outputPath("start-rejected.png") });
      }
      await launch.publishLaunchReady();
      await expect(page.locator(".vibe64-launch-controls__preview-frame")).toBeVisible();
      releaseStart();
      await rejectedStart;
      await expect(failure).toHaveCount(0);
      await expect(page.getByText("Another assistant operation is starting. Try again in a moment.", { exact: true })).toHaveCount(0);
      await expect(page.locator(".vibe64-launch-controls__status-dot--running:visible")).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("preview-recovered.png") });
    });
  }
}

function pageTime(page: Page) {
  return page.evaluate(() => Date.now());
}

// A busy start's retry waits out the client's own 7-second cooldown. The page
// clock runs through all but its last half second while the start count holds,
// then moves past it; the 750 ms stability delay that follows runs in real time.
async function passAutoStartCooldown(page: Page, startTimes: number[]) {
  const starts = startTimes.length;
  await page.clock.runFor(Math.max(0, startTimes[starts - 1] + 6_500 - await pageTime(page)));
  await expectSteady(() => startTimes.length, starts, 500);
  await page.clock.fastForward(1_000);
}

for (const width of [1440, 390]) {
  test(`@preview-contention repeated busy starts recover automatically at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.addInitScript(() => {
      (window as typeof window & { busyErrorShown?: boolean }).busyErrorShown = false;
      new MutationObserver(() => {
        if (document.body?.textContent?.includes("Another assistant operation is starting. Try again in a moment.")) {
          (window as typeof window & { busyErrorShown?: boolean }).busyErrorShown = true;
        }
      }).observe(document, { childList: true, subtree: true, characterData: true });
    });
    await mockLaunchTerminalSocket(page);
    await mockLaunchSession(page, {
      initialLaunchStatus: idleLaunchStatusPayload(launchStatusPayload().outputTargets)
    });
    await page.clock.install();
    let starts = 0;
    const startTimes: number[] = [];
    await page.route("**/output-runs", async (route) => {
      startTimes.push(await pageTime(page));
      if (++starts > 3) {
        await route.fallback();
        return;
      }
      await fulfillJson(route, {
        code: "vibe64_agent_write_mode_busy",
        error: "Another assistant operation is starting. Try again in a moment.",
        ok: false,
        retryable: true
      }, { status: 409 });
    });
    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
    if (width < 600) {
      await page.getByRole("button", { name: "Show project" }).click();
    }
    const waiting = page.getByText("Waiting for the current workspace operation to finish. Preview will retry automatically.");
    await expect(waiting).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("waiting.png") });
    for (let retry = 1; retry <= 3; retry += 1) {
      await passAutoStartCooldown(page, startTimes);
      await expect.poll(() => starts).toBe(retry + 1);
      // A start shows its own progress until its busy answer returns the page to waiting.
      if (retry < 3) await expect(waiting).toBeVisible();
    }
    await expect(page.locator(".vibe64-launch-controls__preview-frame")).toBeVisible();
    await expect(page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app")).toBeVisible();
    await expect(page.locator("strong").filter({ hasText: "Preview could not be started" })).toHaveCount(0);
    expect(await page.evaluate(() => (window as typeof window & { busyErrorShown?: boolean }).busyErrorShown)).toBe(false);
    await expect(page.getByText("Waiting for the current workspace operation to finish. Preview will retry automatically.")).toHaveCount(0);
    expect(starts).toBe(4);
    for (let index = 1; index < startTimes.length; index += 1) {
      expect(startTimes[index] - startTimes[index - 1]).toBeGreaterThanOrEqual(6500);
    }
    await page.screenshot({ path: testInfo.outputPath("repeated-retry-recovered.png") });
  });
}

test("@preview-contention a genuine startup failure appears once and waits for an explicit retry", async ({ page }) => {
  await page.clock.install();
  await mockLaunchTerminalSocket(page);
  await mockLaunchSession(page, {
    initialLaunchStatus: idleLaunchStatusPayload(launchStatusPayload().outputTargets)
  });
  let starts = 0;
  const message = "The configured preview command could not be started.";
  await page.route("**/output-runs", async (route) => {
    if (++starts > 1) return route.fallback();
    await fulfillJson(route, { code: "vibe64_output_start_failed", error: message, ok: false }, { status: 500 });
  });
  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
  await expect(page.getByText(message, { exact: true })).toHaveCount(1);
  await expect(page.getByText(message, { exact: true })).toBeVisible();
  // The page clock runs past a busy start's cooldown and stability delay; a genuine failure still waits.
  await page.clock.runFor(8_500);
  await expectSteady(() => starts, 1, 500);
  await page.getByRole("button", { name: "Restart preview", exact: true }).click();
  await expect(page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app")).toBeVisible();
  await expect(page.getByText(message, { exact: true })).toHaveCount(0);
  expect(starts).toBe(2);
});

test("@preview-contention reload preserves the retry cooldown and recovers", async ({ page }) => {
  await page.clock.install();
  await mockLaunchTerminalSocket(page);
  await mockLaunchSession(page, {
    initialLaunchStatus: idleLaunchStatusPayload(launchStatusPayload().outputTargets)
  });
  const startTimes: number[] = [];
  await page.route("**/output-runs", async (route) => {
    startTimes.push(await pageTime(page));
    if (startTimes.length > 1) return route.fallback();
    await fulfillJson(route, {
      code: "vibe64_agent_write_mode_busy", error: "Another assistant operation is starting. Try again in a moment.",
      ok: false, retryable: true
    }, { status: 409 });
  });
  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
  await expect(page.getByText("Waiting for the current workspace operation to finish. Preview will retry automatically.")).toBeVisible();
  await page.reload();
  // The reloaded page has read its targets and decided about auto-start before its clock moves.
  await expect(page.getByText("Preview is not running. Start it to see the app.")).toBeVisible();
  await passAutoStartCooldown(page, startTimes);
  await expect(page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app")).toBeVisible();
  expect(startTimes).toHaveLength(2);
  expect(startTimes[1] - startTimes[0]).toBeGreaterThanOrEqual(6500);
});

for (const cancelHint of [false, true]) {
  test(`@preview-race preview stays usable while hints ${cancelHint ? "are cancelled by sending" : "finish"}`, async ({ page }, testInfo) => {
    await mockLaunchTerminalSocket(page);
    const launchSession = await mockLaunchSession(page, {
      conversationLog: [{
        assistant: { at: "2026-09-07T00:00:00Z", role: "assistant", text: "The application is ready to preview." },
        turnId: "completed-preview-work"
      }],
      initialLaunchStatus: idleLaunchStatusPayload(launchStatusPayload().outputTargets),
      // The automatic start answers once the hints are pending beside it.
      holdLaunchStarts: true
    });
    await page.route("**/vibe64/settings", (route) => fulfillJson(route, {
      ok: true,
      promptHints: { canEdit: true, enabled: true }
    }));
    const hintGate = Promise.withResolvers<void>();
    let hintStarted = false;
    let hintCancelled = false;
    await page.route("**/prompt-hints", async (route) => {
      hintStarted = true;
      await hintGate.promise;
      await fulfillJson(route, {
        ok: true,
        status: "ready",
        suggestions: ["Review the booking flow", "Check the appointment screen", "Improve the grooming form"]
          .map((prompt, index) => ({
            label: ["Review bookings", "Check appointments", "Improve grooming"][index],
            prompt
          }))
      });
    });
    await page.route("**/prompt-hints/cancel", (route) => {
      hintCancelled = true;
      return fulfillJson(route, { ok: true });
    });
    try {
      await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
      await expect.poll(() => hintStarted).toBe(true);
      await expect(page.getByText("Thinking of a few ideas", { exact: true })).toBeVisible();
      await expect.poll(() => launchSession.getLaunchStartPayloads()).toHaveLength(1);
      launchSession.openLaunchStarts();
      const preview = page.locator(".vibe64-launch-controls__preview-frame");
      await expect(preview).toBeVisible();
      const previewSrc = await preview.getAttribute("src");
      await expect(page.locator(".vibe64-launch-controls__status-dot--running:visible")).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath("preview-with-pending-hints.png") });
      if (cancelHint) {
        // The sent message starts work, so hints stay hidden afterwards.
        launchSession.conversation!.state.workAfterMessage = true;
        await page.getByLabel("Message AI assistant").fill("Check the booking form");
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        await expect.poll(() => launchSession.conversation!.state.messages.length).toBe(1);
        await expect.poll(() => hintCancelled).toBe(true);
      }
      hintGate.resolve();
      await expect(page.getByText("Thinking of a few ideas", { exact: true })).toHaveCount(0);
      if (!cancelHint) {
        await expect(page.getByRole("button", { name: "Use suggestion: Review the booking flow" })).toBeVisible();
      }
      await expect(preview).toBeVisible();
      await expect(preview).toHaveAttribute("src", previewSrc!);
      await expect(page.locator(".vibe64-launch-controls__preview-diagnostic")).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath("preview-after-hints.png") });
    } finally {
      hintGate.resolve();
      launchSession.openLaunchStarts();
    }
  });
}

for (const stopped of [false, true]) {
  test(`@preview-active-restart keeps both restart controls usable with an active AI and ${stopped ? "stopped" : "running"} preview`, async ({ page }, testInfo) => {
    await mockLaunchTerminalSocket(page, { terminalSocketNeverSettles: true });
    const session = sessionPayload();
    session.agentSession.turn.active = true;
    const runningStatus = launchStatusPayload();
    const launchSession = await mockLaunchSession(page, {
      session,
      initialLaunchStatus: stopped ? {
        ...idleLaunchStatusPayload(runningStatus.outputTargets),
        activeTerminal: {
          ...runningStatus.activeTerminal as Record<string, unknown>,
          exitCode: 0,
          running: false,
          status: "exited"
        }
      } : runningStatus
    });
    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
    await expect.poll(() => launchSession.getLaunchStatusRequestCount()).toBeGreaterThan(0);
    expect(launchSession.getLaunchStartPayloads()).toHaveLength(0);

    if (stopped) {
      await page.getByRole("button", { name: "Restart preview", exact: true }).click();
      await expect.poll(() => launchSession.getLaunchStartPayloads()).toHaveLength(1);
    }
    await expect(page.locator(".vibe64-launch-controls__preview-frame")).toBeVisible();

    const startsBeforeToolbar = launchSession.getLaunchStartPayloads().length;
    await page.locator('button[title="Restart preview"]:visible').click();
    await expect.poll(() => launchSession.getLaunchStartPayloads()).toHaveLength(startsBeforeToolbar + 1);
    await page.getByRole("button", { name: "Show run output", exact: true }).click();
    await page.locator(".vibe64-launch-controls__terminal--embedded")
      .getByRole("button", { name: "Restart preview", exact: true }).click();
    await expect.poll(() => launchSession.getLaunchStartPayloads()).toHaveLength(startsBeforeToolbar + 2);
    const restarts = launchSession.getLaunchStartPayloads();
    for (const payload of restarts) {
      expect(payload).toMatchObject({ forceRestart: true, outputTargetId: "dev", startId: expect.stringMatching(LAUNCH_START_ID) });
    }
    expect(new Set(restarts.map((payload) => (payload as { startId?: string }).startId)).size, "each press is its own start")
      .toBe(restarts.length);

    await page.locator(".vibe64-launch-controls__terminal--embedded")
      .getByRole("button", { name: "Close", exact: true }).click();
    await page.getByRole("tab", { name: "Dashboard", exact: true }).click();
    await page.getByRole("tab", { name: "Preview", exact: true }).click();
    await expect(page.locator(".vibe64-launch-controls__preview-frame")).toBeVisible();
    await page.reload();
    await expect(page.locator(".vibe64-launch-controls__preview-frame")).toBeVisible();
    expect(launchSession.getLaunchStartPayloads()).toHaveLength(startsBeforeToolbar + 2);
    for (const width of [390, 900, 1920]) {
      await page.setViewportSize({ width, height: 900 });
      if (width === 390) {
        await page.getByRole("button", { name: "Show project", exact: true }).click();
      }
      await expect(page.locator(".vibe64-launch-controls__preview-frame")).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`active-ai-preview-reloaded-${width}.png`) });
    }
  });
}

test("@preview-lifecycle auto-starts without exposing passive actions", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  const launchSession = await mockLaunchSession(page, {
    initialLaunchStatus: idleLaunchStatusPayload([
      {
        available: true,
        default: false,
        downloads: [],
        id: "built",
        label: "Run built app",
        mode: "interactive",
        presentation: { kind: "web" }
      },
      {
        available: true,
        default: true,
        downloads: [],
        id: "dev",
        label: "Run app",
        mode: "interactive",
        presentation: { kind: "web" }
      }
    ]),
    // The start answers once the test has checked the page while it is pending.
    holdLaunchStarts: true
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  const waitingState = page.locator(".vibe64-launch-controls__preview-empty");
  await expect(waitingState).toBeVisible();
  await expect(waitingState.getByRole("button")).toHaveCount(0);
  await expect.poll(() => launchSession.getLaunchStartPayloads()).toEqual([
    {
      automatic: true,
      outputTargetId: "dev",
      originId: expect.stringMatching(/^tab:/u),
      replacesTerminalSessionId: "",
      // The start names itself, so a held or lost answer is followed to this start.
      startId: expect.stringMatching(LAUNCH_START_ID)
    }
  ]);
  await expect(page.locator(".vibe64-launch-controls__run-button")).toHaveCount(0);
  await expect(page.getByText("Run built app")).toHaveCount(0);
  const startAnswered = page.waitForResponse((response) => response.url().endsWith("/output-runs"));
  launchSession.openLaunchStarts();
  await startAnswered;
});

test("@preview-lifecycle automatically recovers when the first status has no targets", async ({ page }) => {
  await page.clock.install();
  await mockLaunchTerminalSocket(page);
  const launchSession = await mockLaunchSession(page, {
    launchStatusSequence: [
      idleLaunchStatusPayload(),
      idleLaunchStatusPayload([
        {
          available: true,
          default: true,
          downloads: [],
          id: "dev",
          label: "Run app",
          mode: "interactive",
          presentation: { kind: "web" }
        }
      ])
    ]
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  // The page clock runs through the status recovery's first wait and the start's stability delay.
  await runPageClockUntil(page, () => launchSession.getLaunchStartPayloads().length > 0);
  await expect.poll(() => launchSession.getLaunchStartPayloads()).toEqual([
    {
      automatic: true,
      outputTargetId: "dev",
      originId: expect.stringMatching(/^tab:/u),
      replacesTerminalSessionId: "",
      // The start names itself, so a held or lost answer is followed to this start.
      startId: expect.stringMatching(LAUNCH_START_ID)
    }
  ]);
  await expect(page.locator(".vibe64-launch-controls__preview-frame")).toBeVisible();
});

test("@preview-lifecycle refreshes disabled targets after the selected session advances", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  const session = {
    ...sessionPayload(),
    revision: 1
  };
  const launchSession = await mockLaunchSession(page, {
    launchStatusSequence: previewAvailabilitySequence(),
    session
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  await expect(page.getByText("Install dependencies before running the app.")).toBeVisible();
  expect(launchSession.getLaunchStatusRequestCount()).toBe(1);

  session.workspaceSetup = {
    status: "succeeded"
  };
  session.revision = 2;
  await page.getByRole("button", {
    name: "Reload chat"
  }).click();

  await expect.poll(() => launchSession.getLaunchStatusRequestCount()).toBe(2);
  await expect.poll(() => launchSession.getLaunchStartPayloads()).toEqual([
    {
      automatic: true,
      outputTargetId: "dev",
      originId: expect.stringMatching(/^tab:/u),
      replacesTerminalSessionId: "",
      // The start names itself, so a held or lost answer is followed to this start.
      startId: expect.stringMatching(LAUNCH_START_ID)
    }
  ]);
});

test("@preview-lifecycle lets the user recheck a disabled target without a session signal", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  const launchSession = await mockLaunchSession(page, {
    launchStatusSequence: previewAvailabilitySequence()
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  await expect(page.getByText("Install dependencies before running the app.")).toBeVisible();
  expect(launchSession.getLaunchStatusRequestCount()).toBe(1);

  await page.getByRole("button", {
    name: "Check again"
  }).click();

  await expect.poll(() => launchSession.getLaunchStatusRequestCount()).toBe(2);
  await expect.poll(() => launchSession.getLaunchStartPayloads()).toEqual([
    {
      automatic: true,
      outputTargetId: "dev",
      originId: expect.stringMatching(/^tab:/u),
      replacesTerminalSessionId: "",
      // The start names itself, so a held or lost answer is followed to this start.
      startId: expect.stringMatching(LAUNCH_START_ID)
    }
  ]);
});

test("@preview-lifecycle keeps the loading explanation visible until the iframe loads", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  // The page answers once the test has read the loading explanation.
  const launchSession = await mockLaunchSession(page, {
    holdPreviewResponses: true
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  const loadingOverlay = page.locator(".vibe64-launch-controls__preview-overlay");
  await expect(loadingOverlay).toContainText("Loading preview page");
  await expect(loadingOverlay).toContainText("The server is ready; the browser is still loading the app.");
  await expect(loadingOverlay.locator(".vibe64-launch-controls__preview-pulse")).toBeVisible();
  await expect(loadingOverlay.getByRole("button")).toHaveCount(0);
  launchSession.openPreviewResponses();
  await expect(
    page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app")
  ).toBeVisible();
  await expect(page.locator(".vibe64-launch-controls__preview-overlay")).toHaveCount(0);
});

test("@preview-lifecycle becomes usable from the bridge handshake while an app module is pending", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  // The app's module answers once the test has seen the preview usable without it.
  const launchSession = await mockLaunchSession(page, {
    holdPreviewModule: true
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  await expect(
    page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app")
  ).toBeVisible();
  await expect(page.locator(".vibe64-launch-controls__preview-overlay")).toHaveCount(0);
  await expect.poll(() => launchSession.getPreviewModuleRequestCount()).toBe(1);
  expect(launchSession.getPreviewModuleCompleted()).toBe(false);
  launchSession.openPreviewModule();
  await expect.poll(() => launchSession.getPreviewModuleCompleted()).toBe(true);
});

test("@preview-lifecycle reports a failed app module and retries the iframe once", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") {
      consoleErrors.push(message.text());
    }
  });
  await mockLaunchTerminalSocket(page);
  const launchSession = await mockLaunchSession(page, {
    previewModuleFailureCount: 1
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  await expect(page.locator(".v-snackbar__wrapper", {
    hasText: "Preview could not load an application resource. Retrying automatically…"
  })).toBeVisible();
  await expect.poll(() => launchSession.getPreviewModuleRequestCount()).toBe(2);
  await expect.poll(() => launchSession.getPreviewModuleCompleted()).toBe(true);
  await expect.poll(() => launchSession.getPreviewLoadCount()).toBe(2);
  expect(consoleErrors.some((message) => (
    message.includes("[Vibe64 preview]") &&
    message.includes("Application resource failed to load")
  ))).toBe(true);
});

test("@preview-lifecycle bounds automatic retries when an app module keeps failing", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  const launchSession = await mockLaunchSession(page, {
    previewModuleFailureCount: 10
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  await expect(page.locator(".v-snackbar__wrapper", {
    hasText: "Preview could not load an application resource after retrying. Use Reload preview to try again."
  })).toBeVisible();
  await expect.poll(() => launchSession.getPreviewModuleRequestCount()).toBe(2);
  await expectSteady(() => [launchSession.getPreviewLoadCount(), launchSession.getPreviewModuleRequestCount()], [2, 2], 750);
  expect(launchSession.getPreviewModuleCompleted()).toBe(false);
});

test("@preview-lifecycle lets a slow first iframe load finish without restarting it", async ({ page }) => {
  await page.clock.install();
  await mockLaunchTerminalSocket(page);
  const launchSession = await mockLaunchSession(page, {
    holdPreviewResponses: true
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  // The page clock runs 6.5 s while the first page load is still unanswered; the page then answers.
  await expect.poll(() => launchSession.getPreviewLoadCount()).toBe(1);
  await page.clock.runFor(6_500);
  launchSession.openPreviewResponses();
  await expect(
    page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app")
  ).toBeVisible();
  await expect(page.locator(".vibe64-launch-controls__preview-overlay")).toHaveCount(0);
  expect(launchSession.getPreviewLoadCount()).toBe(1);
});

test("@preview-lifecycle token bootstrap redirects once without reloading the clean document", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  const launchSession = await mockLaunchSession(page, {
    previewBootstrapToken: "preview-bootstrap-token"
  });
  try {
    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

    await expect(
      page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app")
    ).toBeVisible();
    await expect.poll(() => launchSession.getPreviewLoadCount()).toBe(2);
    await expectSteady(() => launchSession.getPreviewLoadCount(), 2, 500);
  } finally {
    await launchSession.close();
  }
});

test("@preview-lifecycle stays mounted without reloading while covered by dashboard", async ({ page }) => {
  await page.clock.install();
  await mockLaunchTerminalSocket(page);
  const launchSession = await mockLaunchSession(page);
  let onboardingReads = 0;
  await page.route(`${BASE_URL}${SCOPED_API_PREFIX}/vibe64/onboarding?sessionId=${SESSION_ID}`, async (route) => {
    onboardingReads += 1;
    await fulfillJson(route, {
      available: true,
      inspection: { diagnostics: [], state: "ready", templateEligible: false },
      ok: true,
      source: { rootKind: "session-source", sessionId: SESSION_ID },
      templates: []
    });
  });

  await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
  await expect(page.getByRole("navigation", { name: "Dashboard sections" })).toBeVisible();
  await expect(page.locator(`[data-vibe64-session-runtime-id='${SESSION_ID}']`)).toBeVisible();
  expect(onboardingReads).toBe(0);
  await page.getByRole("tab", { name: "Preview" }).click();

  const previewFrame = page.locator(".vibe64-launch-controls__preview-frame");
  await expect(previewFrame).toHaveCount(1);
  await expect(page.locator(".vibe64-launch-controls__preview-overlay")).toHaveCount(0);
  expect(onboardingReads).toBe(1);

  const initialSrc = await previewFrame.getAttribute("src");
  const initialPreviewLoadCount = launchSession.getPreviewLoadCount();
  await page.evaluate(() => {
    const frame = document.querySelector(".vibe64-launch-controls__preview-frame");
    const shellPane = document.querySelector(".shell-route-transition__pane");
    (window as unknown as { __vibe64ShellPane?: Element | null }).__vibe64ShellPane = shellPane;
    (window as unknown as { __vibe64PreviewFrame?: Element | null }).__vibe64PreviewFrame = frame;
  });

  await page.getByRole("tab", { name: "Dashboard" }).click();
  await expect(page).toHaveURL(new RegExp(`${escapeRegExp(DASHBOARD_PATH)}/env/?$`, "u"));
  // The page clock runs 5.5 s of the covered page's own timers; nothing reads or reloads again.
  await page.clock.runFor(5_500);
  await expectSteady(() => onboardingReads, 1, 500);

  await expect(previewFrame).toHaveCount(1);
  expect(await previewFrame.getAttribute("src")).toBe(initialSrc);
  expect(launchSession.getPreviewLoadCount()).toBe(initialPreviewLoadCount);

  await page.getByRole("tab", { name: "Preview" }).click();
  await expect.poll(() => onboardingReads).toBe(2);
  await expect(previewFrame).toHaveCount(1);
  expect(await previewFrame.getAttribute("src")).toBe(initialSrc);
  expect(launchSession.getPreviewLoadCount()).toBe(initialPreviewLoadCount);
  expect(await previewFrame.evaluate((frame) => (
    frame === (window as unknown as { __vibe64PreviewFrame?: Element }).__vibe64PreviewFrame
  ))).toBe(true);
});

for (const viewport of [{ width: 1280, height: 577 }, { width: 960, height: 700 }, { width: 390, height: 844 }]) {
  test(`starter failures stay in action feedback and hidden completion waits for Preview at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await mockLaunchTerminalSocket(page);
    const launchSession = await mockLaunchSession(page);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    let state = "new";
    let onboardingReads = 0;
    const writes: unknown[] = [];
    const releaseStarter = Promise.withResolvers<void>();
    await page.route(`${BASE_URL}${SCOPED_API_PREFIX}/vibe64/onboarding?sessionId=${SESSION_ID}`, async (route) => {
      onboardingReads += 1;
      await fulfillJson(route, {
        available: true,
        inspection: { diagnostics: [], state, templateEligible: state === "new" },
        ok: true,
        source: { rootKind: "session-source", sessionId: SESSION_ID },
        templates: state === "new" ? [{
          id: "test:jskit/public", technology: "jskit", name: "Local test starter",
          description: "A disposable starting application.", namespace: "test"
        }] : []
      });
    });
    await page.route(`${BASE_URL}${SCOPED_API_PREFIX}/vibe64/templates/apply`, async (route) => {
      writes.push(route.request().postDataJSON());
      if (writes.length === 1) {
        await fulfillJson(route, { ok: false, code: "starter_unavailable", error: "The starter could not be downloaded." }, { status: 400 });
        return;
      }
      await releaseStarter.promise;
      state = "ready";
      await fulfillJson(route, { ok: true });
    });
    try {
      await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
      if (viewport.width <= 960) await page.getByRole("button", { name: "Show project", exact: true }).click();
      const starter = page.getByRole("button", { name: /Local test starter/u });
      await expect(starter).toBeEnabled();
      expect(onboardingReads).toBe(1);
      await starter.focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => writes.length).toBe(1);
      const failureFeedback = page.locator(".v-snackbar__wrapper", { hasText: "The starter could not be downloaded." });
      await expect(failureFeedback).toBeVisible();
      await expect(failureFeedback).toHaveCSS("opacity", "1");
      await expect(failureFeedback).toBeInViewport();
      await page.screenshot({ path: testInfo.outputPath("onboarding-starter-failure.png") });
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(starter).toBeEnabled();
      expect(onboardingReads).toBe(1);

      await starter.focus();
      await page.keyboard.press("Enter");
      await expect.poll(() => writes.length).toBe(2);
      await expect(starter).toBeDisabled();
      await expect(starter).toContainText("Preparing your starter");
      await (viewport.width <= 960
        ? page.getByRole("button", { name: "Go to dashboard", exact: true })
        : page.getByRole("tab", { name: "Dashboard", exact: true })).click();
      await expect(page).toHaveURL(new RegExp(`${escapeRegExp(DASHBOARD_PATH)}/env/?$`, "u"));
      await expect(starter).not.toBeVisible();
      releaseStarter.resolve();
      await expect(page.locator(".project-onboarding__choice")).toContainText("Use this starter");
      expect(onboardingReads).toBe(1);
      await (viewport.width <= 960
        ? page.getByRole("button", { name: "Go to preview", exact: true })
        : page.getByRole("tab", { name: "Preview", exact: true })).click();
      await expect(page.locator(".vibe64-launch-controls__preview-frame")).toBeVisible();
      expect(onboardingReads).toBe(2);
      expect(writes).toEqual([
        { sessionId: SESSION_ID, templateId: "test:jskit/public" },
        { sessionId: SESSION_ID, templateId: "test:jskit/public" }
      ]);
      expect(launchSession.getLaunchStartPayloads()).toHaveLength(0);
      await expect(page.getByRole("dialog")).toHaveCount(0);
      expect(errors).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath("onboarding-starter-ready.png") });
    } finally {
      releaseStarter.resolve();
      await launchSession.close();
    }
  });
}

// Runs at 390px. At 1440px each session's project side is on screen as well, which is what the width changes for this
// behaviour, so the switching itself runs again there in place: each tab is shown once at 1440px (as the 1440px run
// showed each while writing its draft), then the same four switches make no request. The page then opens afresh at
// 1440px.
test("@session-switch-cache loaded session switching makes no chat or repository reloads", async ({ page }) => {
  const [width, wide] = widthsOf([390, 900], [1440, 900]);
  await page.setViewportSize(width);
  await mockLaunchTerminalSocket(page);
  const sessions = [sessionPayload({ sessionName: "Alpha" }), sessionPayload({ sessionId: `${SESSION_ID}-beta`, sessionName: "Beta" })];
  await mockLaunchSession(page, { session: sessions[0], sessionList: sessions });
  await page.route("**/sessions/*/updates/check", async (route) => fulfillJson(route, {
    ok: true, checkedAt: new Date().toISOString(), relationship: "current", updateAvailable: false
  }));
  await page.route("**/sessions/*/work", async (route) => fulfillJson(route, {
    ok: true, unsaved: true, operation: null, updateOperation: null,
    destination: { mode: "managed_git", repository: "example-target-app", branch: "main" }
  }));
  await page.route("**/sessions/*/agent-session", async (route) => fulfillJson(route, { ok: true }));
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const requests: string[] = [];
  let checking = false;
  // The requests still unanswered: the quiet before the window opens is "none in flight", not a timed network idle.
  let inFlight = 0;
  page.on("request", () => { inFlight += 1; });
  page.on("requestfinished", () => { inFlight -= 1; });
  page.on("requestfailed", () => { inFlight -= 1; });
  // AI access is deliberately re-read whenever a session's chat is shown.
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (checking && (/\/sessions\/session-renderer(?:-beta)?(?:\/(?:agent-session|conversation-log|work|updates\/check))?$/u.test(path) ||
      path.endsWith("/model-routing"))) requests.push(`${request.method()} ${path}`);
  });
  const chat = page.locator(".studio-autopilot__chat-panel:visible");
  const composer = chat.getByLabel("Message AI assistant");
  const save = chat.getByRole("button", { name: "Review selected session changes", exact: true });
  const switchWithoutReloads = async () => {
    await expect.poll(() => inFlight).toBe(0);
    checking = true;
    for (const name of ["Alpha", "Beta", "Alpha", "Beta"]) {
      await chat.locator(".studio-ai-sessions__tab", { hasText: name }).click();
      await expect(composer).toHaveValue(`${name}'s retained draft`);
      expect(await save.isEnabled()).toBe(true);
      await expect(chat.getByText("Loading assistant…", { exact: true })).toHaveCount(0);
    }
    // A reload the switches caused would arrive after them: watch for it over a window, not at a network idle.
    await expect.poll(() => inFlight).toBe(0);
    await expectSteady(() => requests.length, 0, 500);
    checking = false;
    expect(requests).toEqual([]);
  };
  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
  for (const name of ["Alpha", "Beta"]) {
    await chat.locator(".studio-ai-sessions__tab", { hasText: name }).click();
    await composer.fill(`${name}'s retained draft`);
    await expect(save).toBeEnabled();
  }
  await switchWithoutReloads();
  await page.setViewportSize(wide);
  for (const name of ["Alpha", "Beta"]) {
    await chat.locator(".studio-ai-sessions__tab", { hasText: name }).click();
    await expect(composer).toHaveValue(`${name}'s retained draft`);
    await expect(save).toBeEnabled();
    await composer.click({ trial: true });
    await expectUsableIn(page, SESSION_AREA, wide.name);
  }
  await switchWithoutReloads();
  await page.reload();
  await expect(chat.locator(".studio-ai-sessions__tab", { hasText: "Alpha" })).toBeVisible();
  await expectUsableIn(page, SESSION_AREA, wide.name);
  expect(errors).toEqual([]);
});

test("embedded preview stays mounted when switching selected sessions", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  const alphaSession = sessionPayload({
    sessionId: "session-alpha",
    sessionName: "Alpha"
  });
  const betaSession = sessionPayload({
    sessionId: "session-beta",
    sessionName: "Beta"
  });
  await mockLaunchSession(page, {
    session: alphaSession,
    sessionList: [alphaSession, betaSession]
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
  const visibleSessionTab = (name: string) => page.locator(
    ".studio-ai-session-runtime:not([style*='display: none']) .studio-ai-sessions__tab",
    { hasText: name }
  );
  await visibleSessionTab("Alpha").click();

  const alphaRuntime = page.locator("[data-vibe64-session-runtime-id='session-alpha']");
  const alphaPreviewFrame = alphaRuntime.locator(".vibe64-launch-controls__preview-frame");
  await expect(alphaPreviewFrame).toHaveCount(1);
  const initialSrc = await alphaPreviewFrame.getAttribute("src");
  await page.evaluate(() => {
    const frame = document.querySelector("[data-vibe64-session-runtime-id='session-alpha'] .vibe64-launch-controls__preview-frame");
    (window as unknown as { __vibe64AlphaPreviewFrame?: Element | null }).__vibe64AlphaPreviewFrame = frame;
  });

  await visibleSessionTab("Beta").click();
  await expect(page.locator("[data-vibe64-session-runtime-id='session-beta']")).toBeVisible();

  await visibleSessionTab("Alpha").click();
  await expect(alphaRuntime).toBeVisible();
  await expect(alphaPreviewFrame).toHaveCount(1);
  expect(await alphaPreviewFrame.getAttribute("src")).toBe(initialSrc);
  await expect.poll(async () => page.evaluate(() => {
    const frame = document.querySelector("[data-vibe64-session-runtime-id='session-alpha'] .vibe64-launch-controls__preview-frame");
    const refs = window as unknown as { __vibe64AlphaPreviewFrame?: Element | null };
    return frame === refs.__vibe64AlphaPreviewFrame;
  })).toBe(true);
});

test("mobile project navigation uses action labels after showing the project pane", async ({ page }) => {
  await page.setViewportSize({
    height: 844,
    width: 390
  });
  await mockLaunchTerminalSocket(page);
  await mockLaunchSession(page);

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  await expect(page.getByRole("button", {
    name: "Show project"
  })).toBeVisible();
  await expect(page.getByRole("tab", {
    exact: true,
    name: "Preview"
  })).toHaveCount(0);
  await expect(page.getByRole("tab", {
    exact: true,
    name: "Dashboard"
  })).toHaveCount(0);

  await page.getByRole("button", {
    name: "Show project"
  }).click();

  await expect(page.getByRole("tab", {
    exact: true,
    name: "Go to preview"
  })).toHaveCount(0);
  await expect(page.getByRole("tab", {
    exact: true,
    name: "Go to dashboard"
  })).toHaveCount(0);
  await expect(page.getByRole("button", {
    exact: true,
    name: "Go to dashboard"
  })).toBeVisible();
});

test("mobile shows either the chat or project pane at full width", async ({ page }) => {
  await page.setViewportSize({
    height: 844,
    width: 390
  });
  await mockLaunchTerminalSocket(page);
  await mockLaunchSession(page);

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  const shell = page.locator(".studio-autopilot");
  const chat = page.getByRole("region", { name: "Session chat", exact: true });
  const project = page.getByRole("region", { name: "Project", exact: true });

  await expect(chat).toBeVisible();
  await expect(project).toBeHidden();
  await expect.poll(async () => ({
    chat: Math.round((await chat.boundingBox())?.width || 0),
    shell: Math.round((await shell.boundingBox())?.width || 0)
  })).toEqual({
    chat: 390,
    shell: 390
  });

  await page.getByRole("button", {
    name: "Show project"
  }).click();

  await expect(chat).toBeHidden();
  await expect(project).toBeVisible();
  await expect.poll(async () => ({
    project: Math.round((await project.boundingBox())?.width || 0),
    shell: Math.round((await shell.boundingBox())?.width || 0)
  })).toEqual({
    project: 390,
    shell: 390
  });
});

test("mobile dashboard section links keep the active project slug", async ({ page }) => {
  await page.setViewportSize({
    height: 844,
    width: 390
  });
  await mockLaunchTerminalSocket(page);
  await mockLaunchSession(page);

  await page.goto(`${BASE_URL}${DASHBOARD_PATH}/env`);
  // A phone opens a Dashboard page's address on the project side, the chat behind Show chat.
  await expect(page.getByRole("button", { name: "Show chat", exact: true })).toBeVisible();
  await page.locator(".v-select").filter({ has: page.getByRole("combobox", { name: "Dashboard section" }) }).click();
  await openMenu(page).getByRole("option", { name: "Project settings", exact: true }).click();

  await expect(page).toHaveURL(`${BASE_URL}${DASHBOARD_PATH}/settings`);
  expect(page.url()).not.toContain("[slug]");
});

// 1600px shows the preview's own create button beside the chat and creates from it; 390 and 960px create from the
// toolbar, so 960px merges into 390px and 1600px keeps its own run. At 960px each state the behaviour acts in is
// checked in place (the toolbar's create usable, its pending box the size of its idle box, no sideways scroll), and
// the page then opens afresh at 960px.
for (const { viewportWidth, otherWidths } of [
  { viewportWidth: 390, otherWidths: widthsOf([960, 900]) },
  { viewportWidth: 1600, otherWidths: [] as Width[] }
]) {
  test(`@preview-lifecycle session creation is single-flight and visibly pending at ${[viewportWidth, ...otherWidths.map((other) => other.width)].join("px and ")}px`, async ({ page }) => {
    await page.setViewportSize({
      height: viewportWidth === 390 ? 844 : 900,
      width: viewportWidth
    });
    await mockLaunchTerminalSocket(page);
    const creation = await mockLaunchSession(page, {
      sessionCreationDeferred: true,
      sessionCreationOutcomes: ["failure", "success", "success"],
      sessionList: []
    });

    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

    const toolbarCreate = page.locator("button.studio-ai-sessions__create-button:visible");
    const previewCreate = page.locator("button.studio-ai-sessions__preview-create-button");
    await expect(toolbarCreate).toBeVisible();
    if (viewportWidth >= 1600) {
      await expect(previewCreate).toBeVisible();
    } else {
      await expect(previewCreate).toBeHidden();
    }
    const firstTrigger = viewportWidth >= 1600 ? previewCreate : toolbarCreate;
    const idleBox = await firstTrigger.boundingBox();
    const atOthers = (check: (other: Width) => Promise<void>) => otherWidths.length > 0
      ? atOtherWidths(page, otherWidths, check) : Promise.resolve();
    const otherIdleBoxes = new Map<string, Awaited<ReturnType<typeof toolbarCreate.boundingBox>>>();
    await atOthers(async (other) => {
      await expect(toolbarCreate).toBeVisible();
      await expect(previewCreate).toBeHidden();
      otherIdleBoxes.set(other.name, await toolbarCreate.boundingBox());
      await toolbarCreate.click({ trial: true });
      await expectUsableIn(page, SESSION_AREA, other.name);
    });

    await firstTrigger.click();
    await atOthers(async (other) => {
      await page.getByRole("dialog").locator(".vibe64-assistant-dialog__actions button").last().click({ trial: true });
      await expectUsableIn(page, SESSION_AREA, other.name);
    });
    const dialogCreate = await submitAssistantSessionDialog(page, {
      doubleSubmit: true
    });

    await expect.poll(() => creation.getSessionCreationRequestCount()).toBe(1);
    await expect(dialogCreate).toBeDisabled();
    await expect(dialogCreate).toHaveAttribute("aria-busy", "true");
    await expect(dialogCreate).toHaveText("Creating session…");
    await expect(toolbarCreate).toBeDisabled();
    await expect(toolbarCreate).toHaveAttribute("aria-busy", "true");
    await expect(toolbarCreate).toHaveAttribute("aria-label", "Creating session…");
    await expect(toolbarCreate).toHaveAttribute("title", "Creating session…");
    if (viewportWidth >= 1600) {
      await expect(previewCreate).toBeDisabled();
      await expect(previewCreate).toHaveText("Creating session…");
      await expect(previewCreate).toHaveAttribute("aria-busy", "true");
    }
    const pendingBox = await firstTrigger.boundingBox();
    expect(Math.abs((pendingBox?.width || 0) - (idleBox?.width || 0))).toBeLessThan(1);
    expect(Math.abs((pendingBox?.height || 0) - (idleBox?.height || 0))).toBeLessThan(1);
    await expect(page.locator(".v-progress-circular")).toHaveCount(0);
    await atOthers(async (other) => {
      await expect(toolbarCreate).toBeDisabled();
      const otherPendingBox = await toolbarCreate.boundingBox();
      const otherIdleBox = otherIdleBoxes.get(other.name);
      expect(Math.abs((otherPendingBox?.width || 0) - (otherIdleBox?.width || 0))).toBeLessThan(1);
      expect(Math.abs((otherPendingBox?.height || 0) - (otherIdleBox?.height || 0))).toBeLessThan(1);
    });

    creation.releaseNextSessionCreation();
    await expect(toolbarCreate).toBeEnabled();
    await expect(toolbarCreate).not.toHaveAttribute("aria-busy", "true");
    await expect(toolbarCreate).toHaveAttribute("aria-label", "New session");
    await expect(page.getByText("Session creation failed for this test.", {
      exact: true
    })).toBeVisible();
    await expect(dialogCreate).toBeEnabled();
    await expect(dialogCreate).toHaveText("Create session");
    await expect(dialogCreate).toBeFocused();
    expect(creation.getSessionCreationRequestCount()).toBe(1);

    await dialogCreate.press("Enter");
    await expect.poll(() => creation.getSessionCreationRequestCount()).toBe(2);
    await expect(toolbarCreate).toBeDisabled();
    creation.releaseNextSessionCreation();

    await expect(page.locator(".studio-ai-sessions__tab:visible")).toHaveCount(1);
    await expect(page.locator(".studio-ai-sessions__tab-label:visible")).toHaveText("Created 2");
    expect(creation.getSessionCreationRequestCount()).toBe(2);

    const activeToolbarCreate = page.locator("button.studio-ai-sessions__create-button");
    await atOthers(async (other) => {
      await expect(page.locator(".studio-ai-sessions__tab-label:visible")).toHaveText("Created 2");
      await activeToolbarCreate.click({ trial: true });
      await expectUsableIn(page, SESSION_AREA, other.name);
    });
    await activeToolbarCreate.click();
    await submitAssistantSessionDialog(page);
    await expect.poll(() => creation.getSessionCreationRequestCount()).toBe(3);
    await expect(activeToolbarCreate).toBeDisabled();
    await expect(activeToolbarCreate).toHaveAttribute("aria-busy", "true");
    creation.releaseNextSessionCreation();
    await expect(page.locator(".studio-ai-sessions__tab:visible")).toHaveCount(2);
    await expect(page.locator(".studio-ai-sessions__tab-label:visible")).toHaveText([
      "Created 2",
      "Created 3"
    ]);
    expect(creation.getSessionCreationRequestCount()).toBe(3);
    await expect.poll(() => page.evaluate(() => (
      document.documentElement.scrollWidth <= window.innerWidth
    ))).toBe(true);
    await atOthers(async (other) => {
      await expect(page.locator(".studio-ai-sessions__tab-label:visible")).toHaveText(["Created 2", "Created 3"]);
      await expect.poll(() => page.evaluate(() => (
        document.documentElement.scrollWidth <= window.innerWidth
      ))).toBe(true);
      await expectUsableIn(page, SESSION_AREA, other.name);
    });
    // The page opens afresh at each other width: the toolbar's create, the preview's hidden, nothing scrolls sideways.
    for (const other of otherWidths) {
      await page.setViewportSize(other);
      await page.reload();
      await expect(page.locator(".studio-ai-sessions__tab:visible")).toHaveCount(2);
      await expect(activeToolbarCreate).toBeVisible();
      await expect(previewCreate).toBeHidden();
      await activeToolbarCreate.click({ trial: true });
      await expect.poll(() => page.evaluate(() => (
        document.documentElement.scrollWidth <= window.innerWidth
      ))).toBe(true);
      await expectUsableIn(page, SESSION_AREA, other.name);
    }
  });
}

// Runs at 390px. At 960 and 1600px the create actions are checked in place before and after the one session is
// created (the preview's create shown only at 1600px), and the reload that ends the behaviour happens at every width.
test("@preview-lifecycle an occupied shared database exposes no session creation action", async ({ page }) => {
  const [width, ...otherWidths] = widthsOf([390, 844], [960, 900], [1600, 900]);
  await page.setViewportSize(width);
  await mockLaunchTerminalSocket(page);
  const creation = await mockLaunchSession(page, {
    sessionList: [],
    sharedDevelopmentDatabase: true
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  const toolbarCreate = page.locator("button.studio-ai-sessions__create-button");
  const previewCreate = page.locator("button.studio-ai-sessions__preview-create-button");
  const createActions = async (at: Width) => {
    await expect(toolbarCreate).toBeVisible();
    if (at.width >= 1600) {
      await expect(previewCreate).toBeVisible();
      await previewCreate.click({ trial: true });
    } else {
      await expect(previewCreate).toBeHidden();
    }
    await toolbarCreate.click({ trial: true });
  };
  await createActions(width);
  await atOtherWidths(page, otherWidths, async (other) => {
    await createActions(other);
    await expectUsableIn(page, SESSION_AREA, other.name);
  });

  await toolbarCreate.click();
  await atOtherWidths(page, otherWidths, async (other) => {
    await page.getByRole("dialog").locator(".vibe64-assistant-dialog__actions button").last().click({ trial: true });
    await expectUsableIn(page, SESSION_AREA, other.name);
  });
  await submitAssistantSessionDialog(page);
  await expect.poll(() => creation.getSessionCreationRequestCount()).toBe(1);
  await expect(page.locator(".studio-ai-sessions__tab:visible")).toHaveCount(1);
  await expect(page.locator(
    ".studio-ai-sessions__tab:visible[data-vibe64-session-id='session-created-1']"
  )).toBeFocused();
  await expect(toolbarCreate).toHaveCount(0);
  await expect(previewCreate).toHaveCount(0);
  await atOtherWidths(page, otherWidths, async (other) => {
    await expect(page.locator(".studio-ai-sessions__tab:visible")).toHaveCount(1);
    await expect(toolbarCreate).toHaveCount(0);
    await expect(previewCreate).toHaveCount(0);
    await expectUsableIn(page, SESSION_AREA, other.name);
  });

  // The server's own refusal (409 vibe64_session_creation_limit) is proved in tests/server/vibe64SessionsDirect.unit.test.js;
  // this test's mock answers it itself, so it is not asserted here.
  await page.evaluate(async ({ apiPrefix }) => {
    await fetch(`${apiPrefix}/vibe64/sessions/session-created-1/archive`, {
      body: "{}",
      headers: {
        "content-type": "application/json"
      },
      method: "POST"
    });
  }, {
    apiPrefix: SCOPED_API_PREFIX
  });
  // The reload that ends the behaviour opens the page afresh at each width, with the create actions back.
  for (const at of [width, ...otherWidths]) {
    await page.setViewportSize(at);
    await page.reload();
    await createActions(at);
    await expect.poll(() => page.evaluate(() => (
      document.documentElement.scrollWidth <= window.innerWidth
    ))).toBe(true);
    await expectUsableIn(page, SESSION_AREA, at.name);
  }
});

for (const viewport of [{ width: 1280, height: 900 }, { width: 960, height: 900 }, { width: 390, height: 844 }]) {
  test(`source-owned Collaboration and Engineering settings recover and stay isolated at ${viewport.width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await mockLaunchTerminalSocket(page);
    const sessionA = sessionPayload({ sessionId: "settings-a", sessionName: "Settings A" });
    const sessionB = sessionPayload({ sessionId: "settings-b", sessionName: "Settings B" });
    await mockLaunchSession(page, { session: sessionA, sessionList: [sessionA, sessionB] });
    const choices = {
      tone: [
        { id: "encouraging", name: "Encouraging" },
        { id: "playful", name: "Playful and cheeky" },
        { id: "direct", name: "Direct" },
        { id: "military", name: "Crisp and military" }
      ],
      responseLength: [
        { id: "very_short", name: "Very short" },
        { id: "concise", name: "Concise" },
        { id: "balanced", name: "Balanced" },
        { id: "detailed", name: "Detailed" }
      ],
      experience: [
        { id: "beginner", name: "Beginner" },
        { id: "comfortable", name: "Comfortable" },
        { id: "expert", name: "Expert" }
      ],
      explanationStyle: [
        { id: "conclusions", name: "Conclusions only" },
        { id: "concise", name: "Concise rationale" },
        { id: "teaching", name: "Teaching detail" }
      ]
    };
    const profiles = [
      { id: "focused.v1", name: "Focused", description: "Small, direct changes for ordinary product work." },
      { id: "durable.v1", name: "Durable product", description: "Long-lived product work with explicit compatibility and operational care." },
      { id: "high-assurance.v1", name: "High assurance", description: "Security- or reliability-critical work backed by explicit risks and evidence." }
    ];
    const settings: Record<string, { collaboration: Record<string, string>; profile: string }> = {
      "settings-a": {
        collaboration: {
          tone: "encouraging", responseLength: "concise", experience: "comfortable",
          explanationStyle: "concise", requirements: "Source A requirements."
        },
        profile: "focused.v1"
      },
      "settings-b": {
        collaboration: {
          tone: "direct", responseLength: "balanced", experience: "beginner",
          explanationStyle: "conclusions", requirements: "Source B requirements."
        },
        profile: "durable.v1"
      }
    };
    const originalA = structuredClone(settings[sessionA.sessionId]);
    const writes: Record<string, Record<string, string>[]> = { collaboration: [], engineering: [] };
    const heldReads: string[] = [];
    const canonicalReads = {
      collaboration: Promise.withResolvers<void>(),
      engineering: Promise.withResolvers<void>()
    };
    let failWrite = "";
    let failRead = "";
    let holdRead = "";
    // What the route saw that the test does not allow: recorded here and asserted from the test body, because an
    // assertion that throws inside a route handler leaves the request unanswered and ends the test on a vague timeout.
    const routeProblems: string[] = [];
    const settingsRoute = new RegExp(
      `^${escapeRegExp(`${BASE_URL}${SCOPED_API_PREFIX}/vibe64/settings`)}(?:/(?:collaboration|engineering))?(?:\\?.*)?$`,
      "u"
    );
    await page.route(settingsRoute, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const kind = url.pathname.endsWith("/engineering") ? "engineering" : "collaboration";
      const payload = request.method() === "PUT" ? request.postDataJSON() as Record<string, string> : null;
      // The persistent session panel also reads the selected-source policy without a query.
      const sessionId = payload ? payload.sessionId : url.searchParams.get("sessionId") || sessionA.sessionId;
      const selected = settings[sessionId];
      if (!selected) {
        routeProblems.push(`${request.method()} ${url.pathname} named the unknown session ${sessionId}`);
        await fulfillJson(route, { errors: [{ code: "not_found", message: "Unknown session." }], ok: false }, { status: 404 });
        return;
      }
      if (payload) {
        writes[kind].push(payload);
        if (failWrite === kind) {
          await fulfillJson(route, {
            errors: [{ code: "validation_failed", message: `${kind} save failed for this test.` }],
            ok: false
          }, { status: 400 });
          return;
        }
        if (kind === "engineering") {
          selected.profile = payload.profile;
        } else {
          const { sessionId: targetSessionId, ...collaboration } = payload;
          if (targetSessionId !== sessionB.sessionId) routeProblems.push(`collaboration was saved for ${targetSessionId}`);
          selected.collaboration = collaboration;
        }
      } else {
        if (request.method() !== "GET") routeProblems.push(`${request.method()} ${url.pathname} was neither a read nor a save`);
        if (holdRead === kind && sessionId === sessionB.sessionId) {
          heldReads.push(kind);
          await canonicalReads[kind].promise;
        }
        if (failRead === kind && sessionId === sessionB.sessionId) {
          await fulfillJson(route, {
            errors: [{ code: "settings_unavailable", message: `${kind} read failed for this test.` }],
            ok: false
          }, { status: 400 });
          return;
        }
      }
      const source = { projectSlug: "example-target-app", rootKind: "session-source", sessionId };
      const collaboration = {
        ...selected.collaboration, available: true, canEdit: true, choices,
        source, status: "configured", unavailableReason: ""
      };
      await fulfillJson(route, kind === "engineering"
        ? {
            engineering: {
              available: true, profile: profiles.find((profile) => profile.id === selected.profile),
              profiles, source, status: "configured", unavailableReason: ""
            },
            ok: true,
            projectSlug: "example-target-app"
          }
        : {
            collaboration,
            developmentDatabase: { managed: false },
            ok: true,
            projectSlug: "example-target-app",
            promptHints: { canEdit: true, enabled: true }
          });
    });

    const approaches = [
      {
        kind: "collaboration", region: "AI behaviour", save: "Save collaboration",
        fields: [
          { label: "Tone", dirtyA: "Playful and cheeky", storedB: "Direct", dirtyB: "Crisp and military" },
          { label: "Response length", dirtyA: "Detailed", storedB: "Balanced", dirtyB: "Very short" },
          { label: "Experience level", dirtyA: "Expert", storedB: "Beginner", dirtyB: "Comfortable" },
          { label: "Explanation style", dirtyA: "Teaching detail", storedB: "Conclusions only", dirtyB: "Concise rationale" }
        ],
        payload: {
          tone: "military", responseLength: "very_short", experience: "comfortable",
          explanationStyle: "concise", requirements: "Source B only.\nUse Australian English.",
          sessionId: sessionB.sessionId
        }
      },
      {
        kind: "engineering", region: "Engineering approach", save: "Save engineering approach",
        fields: [{ label: "Engineering profile", dirtyA: "High assurance", storedB: "Durable product", dirtyB: "Focused" }],
        payload: { profile: "focused.v1", sessionId: sessionB.sessionId }
      }
    ] as const;
    try {
      await page.goto(`${BASE_URL}${DASHBOARD_PATH}/settings?sessionId=${sessionA.sessionId}`);
      // A phone or tablet opens a Dashboard page's address on the project side, the chat behind Show chat.
      if (viewport.width <= 960) {
        await expect(page.getByRole("button", { name: "Show chat", exact: true })).toBeVisible();
      }
      const panel = page.locator(".project-settings:visible");
      await expect(panel.getByRole("heading", { name: "Project settings", exact: true })).toBeVisible();
      const originalPanel = await panel.elementHandle();
      expect(originalPanel).not.toBeNull();
      for (const approach of approaches) {
        const section = panel.getByRole("region", { name: approach.region, exact: true });
        for (const field of approach.fields) {
          const control = section.getByRole("combobox", { name: field.label, exact: true });
          await control.focus();
          await control.press("Enter");
          const option = openMenu(page).getByRole("option", { name: field.dirtyA, exact: true });
          await option.focus();
          await option.press("Enter");
          await expect(control).toHaveValue(field.dirtyA);
        }
        await expect(section.getByRole("button", { name: approach.save, exact: true })).toBeEnabled();
      }
      await panel.getByRole("textbox", { name: "Project requirements (optional)", exact: true }).fill("Unsaved source A only.");

      // Controlled URL navigation exercises Vue Router without remounting Settings.
      // There is no ordinary Settings link that chooses an explicit source session.
      await page.evaluate((href) => {
        window.history.pushState({ ...window.history.state }, "", href);
        window.dispatchEvent(new PopStateEvent("popstate", { state: window.history.state }));
      }, `${DASHBOARD_PATH}/settings?sessionId=${sessionB.sessionId}`);
      await expect(page).toHaveURL(`${BASE_URL}${DASHBOARD_PATH}/settings?sessionId=${sessionB.sessionId}`);
      await expect(panel.getByRole("textbox", { name: "Project requirements (optional)", exact: true })).toHaveValue("Source B requirements.");
      expect(await originalPanel!.evaluate((node) => node.isConnected && node === document.querySelector(".project-settings"))).toBe(true);
      for (const approach of approaches) {
        const section = panel.getByRole("region", { name: approach.region, exact: true });
        for (const field of approach.fields) {
          await expect(section.getByRole("combobox", { name: field.label, exact: true })).toHaveValue(field.storedB);
        }
        await expect(section.getByRole("button", { name: approach.save, exact: true })).toBeDisabled();
      }

      for (const approach of approaches) {
        const section = panel.getByRole("region", { name: approach.region, exact: true });
        for (const field of approach.fields) {
          const control = section.getByRole("combobox", { name: field.label, exact: true });
          await control.scrollIntoViewIfNeeded();
          await expect(control).toBeVisible();
          const bounds = await control.boundingBox();
          expect(bounds).not.toBeNull();
          expect(bounds!.x).toBeGreaterThanOrEqual(0);
          expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(viewport.width);
          await control.focus();
          await control.press("Enter");
          const option = openMenu(page).getByRole("option", { name: field.dirtyB, exact: true });
          await option.focus();
          await option.press("Enter");
          await expect(control).toHaveValue(field.dirtyB);
        }
        const requirements = panel.getByRole("textbox", { name: "Project requirements (optional)", exact: true });
        if (approach.kind === "collaboration") {
          await requirements.fill(approach.payload.requirements);
        }
        const save = section.getByRole("button", { name: approach.save, exact: true });
        failWrite = approach.kind;
        await save.focus();
        await save.press("Enter");
        await expect(page.locator(".v-snackbar__wrapper", { hasText: `${approach.kind} save failed for this test.` })).toBeVisible();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await expect(page.locator(".v-overlay__scrim:visible")).toHaveCount(0);
        await expect(save).toBeEnabled();
        expect(writes[approach.kind]).toEqual([approach.payload]);
        for (const field of approach.fields) {
          const control = section.getByRole("combobox", { name: field.label, exact: true });
          await expect(control).toBeEnabled();
          await expect(control).toHaveValue(field.dirtyB);
        }
        if (approach.kind === "collaboration") {
          await expect(requirements).toHaveValue(approach.payload.requirements);
        }

        failWrite = "";
        holdRead = approach.kind;
        await save.focus();
        await save.press("Enter");
        await expect.poll(() => heldReads.includes(approach.kind)).toBe(true);
        // The PUT is fulfilled; only its follow-up canonical GET remains pending.
        const pendingSave = section.getByRole("button", { name: "Saving…", exact: true });
        await expect(pendingSave).toBeDisabled();
        for (const field of approach.fields) {
          await expect(section.getByRole("combobox", { name: field.label, exact: true })).toBeDisabled();
        }
        if (approach.kind === "collaboration") {
          await expect(requirements).toBeDisabled();
        }
        await pendingSave.evaluate((button) => (button as HTMLButtonElement).click());
        expect(writes[approach.kind]).toEqual([approach.payload, approach.payload]);
        await pendingSave.scrollIntoViewIfNeeded();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await page.screenshot({ path: testInfo.outputPath(`${approach.kind}-canonical-read-pending.png`) });

        failRead = approach.kind;
        holdRead = "";
        canonicalReads[approach.kind].resolve();
        // A later read that fails keeps the forms and their values, its refusal and Retry in an alert above them.
        const loadError = panel.locator('[data-test="project-settings-load-error"]');
        await expect(loadError).toBeVisible();
        await expect(loadError).toContainText(`${approach.kind} read failed for this test.`);
        await expect(panel.getByRole("heading", { name: "Project settings could not load", exact: true })).toHaveCount(0);
        for (const field of approach.fields) {
          await expect(section.getByRole("combobox", { name: field.label, exact: true })).toHaveValue(field.dirtyB);
        }
        failRead = "";
        const retry = loadError.getByRole("button", { name: "Retry", exact: true });
        await retry.focus();
        await retry.press("Enter");
        await expect(loadError).toHaveCount(0);
        for (const field of approach.fields) {
          const control = section.getByRole("combobox", { name: field.label, exact: true });
          await expect(control).toBeEnabled();
          await expect(control).toHaveValue(field.dirtyB);
        }
        if (approach.kind === "collaboration") {
          await expect(requirements).toHaveValue(approach.payload.requirements);
        }
        await expect(save).toBeDisabled();
        expect(writes[approach.kind]).toEqual([approach.payload, approach.payload]);
        await save.scrollIntoViewIfNeeded();
        await expect(page.getByRole("dialog")).toHaveCount(0);
        await page.screenshot({ path: testInfo.outputPath(`${approach.kind}-read-retry-ready.png`) });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      }
      expect(settings[sessionA.sessionId]).toEqual(originalA);
      expect(routeProblems).toEqual([]);
    } finally {
      canonicalReads.collaboration.resolve();
      canonicalReads.engineering.resolve();
      await page.unroute(settingsRoute);
    }
  });
}

for (const source of [
  { endpoint: "settings", sessionId: "" },
  { endpoint: "settings", sessionId: "settings-a" },
  { endpoint: "settings/engineering", sessionId: "settings-a" }
]) {
  test(`delayed settings reads end with their project: ${source.endpoint}, ${source.sessionId || "selected source"}`, async ({ page }) => {
    page.setDefaultTimeout(10_000);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.clock.install();
    await mockLaunchTerminalSocket(page);
    const session = sessionPayload({ sessionId: "settings-a", sessionName: "Settings A" });
    await mockLaunchSession(page, { session, sessionList: [session] });
    const projects = ["example-target-app", "other-target-app"].map((slug) => ({
      external: false, name: slug, path: `/workspace/${slug}`, selected: true,
      slug, source: "workspace", runtime: { open: true }
    }));
    await page.route(/\/api(?:\/app\/[^/]+)?\/vibe64\/projects(?:\?.*)?$/u, async (route) => {
      const slug = /\/app\/project\/([^/]+)/u.exec(page.url())?.[1];
      const currentProject = projects.find((project) => project.slug === slug);
      await fulfillJson(route, {
        ok: true, hasSelection: true, currentProject, projects,
        projectsRoot: "/workspace", targetRoot: currentProject!.path
      });
    });
    const response = {
      ok: true, promptHints: { enabled: true, canEdit: true },
      collaboration: { available: false, canEdit: false },
      engineering: { available: false }
    };
    const reads: Array<{ slug: string; route: Route }> = [];
    let otherProjectRead = false;
    let abandonedRead = false;
    page.on("requestfailed", (request) => {
      if (request.url() === reads[0]?.route.request().url()) abandonedRead = true;
    });
    await page.route(/\/api(?:\/app\/[^/]+)?\/vibe64\/settings(?:\/engineering)?(?:\?.*)?$/u, async (route) => {
      const url = new URL(route.request().url());
      const slug = /\/api\/app\/([^/]+)/u.exec(url.pathname)?.[1] || "unscoped";
      if (slug === "other-target-app" && url.pathname.endsWith("/vibe64/settings")) otherProjectRead = true;
      if (url.pathname.endsWith(`/vibe64/${source.endpoint}`) && (url.searchParams.get("sessionId") || "") === source.sessionId) {
        reads.push({ slug, route });
        if (slug === "example-target-app") return;
      }
      await fulfillJson(route, response);
    });

    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/settings${source.sessionId ? `?sessionId=${source.sessionId}` : ""}`);
    await expect.poll(() => reads.length).toBe(1);
    expect(reads[0].slug).toBe("example-target-app");
    await page.getByRole("button", { name: "example-target-app", exact: true }).click();
    await page.getByRole("list").getByText("other-target-app", { exact: true }).click();
    await expect(page).toHaveURL(`${BASE_URL}/app/project/other-target-app`);
    await expect.poll(() => otherProjectRead).toBe(true);
    // Leaving the project cancels its pending read, so no retry can reach either project.
    await expect.poll(() => abandonedRead).toBe(true);
    const afterSwitch = reads.length;
    await page.clock.runFor(3_000);
    expect(reads.slice(afterSwitch).filter((read) => read.slug === "example-target-app")).toEqual([]);
  });
}

// Every assertion here is on what the page shows when it opens, so it is set up once and opens at each width in turn
// through that width's navigation, every assertion at every width.
test("@preview-lifecycle shared database choice is unavailable with multiple sessions", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  await mockProjectGateReady(page);
  await page.route(/\/api(?:\/app\/[^/]+)?\/vibe64\/settings(?:\/engineering)?(?:\?.*)?$/u, async (route) => {
    if (new URL(route.request().url()).pathname.endsWith("/engineering")) {
      await fulfillJson(route, { ok: true, engineering: { available: false } });
      return;
    }
    await fulfillJson(route, {
      collaboration: {
        available: true,
        canEdit: true,
        choices: {},
        experience: "comfortable",
        explanationStyle: "concise",
        requirements: "",
        responseLength: "concise",
        source: { rootKind: "session-source", sessionId: "session-a" },
        status: "configured",
        tone: "encouraging",
        unavailableReason: ""
      },
      developmentDatabase: {
        canChange: false,
        disabledReason: "Close all 2 open sessions (First task, Second task) before changing the development database.",
        managed: true,
        openSessionCount: 2,
        options: {
          project: {
            available: false,
            disabledReason: "A shared database allows one open session, but this project has 2. Close all 2 open sessions (First task, Second task) before choosing it."
          },
          session: {
            available: true
          }
        },
        scope: "session"
      },
      ok: true,
      promptHints: { canEdit: true, enabled: true }
    });
  });

  for (const at of widthsOf([390, 844], [960, 900], [1600, 900])) {
    await page.setViewportSize(at);
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/settings`);
    // A phone or tablet opens a Dashboard page's address on the project side, the chat behind Show chat.
    if (at.width <= 980) {
      await expect(page.getByRole("button", { name: "Show chat", exact: true })).toBeVisible();
    }

    await expect(page.getByRole("heading", {
      name: "Project settings"
    })).toBeVisible();
    const sessionDatabase = page.getByRole("radio", {
      name: "A separate database for each session"
    });
    const sharedDatabase = page.getByRole("radio", {
      name: "One database shared by this project"
    });
    await expect(sessionDatabase).toBeEnabled();
    await expect(sessionDatabase).toBeChecked();
    await expect(sharedDatabase).toBeDisabled();
    await expect(sharedDatabase).toHaveAttribute(
      "aria-describedby",
      "development-database-project-reason"
    );
    await expect(page.locator("#development-database-project-reason")).toContainText(
      "this project has 2"
    );
    await expect(page.getByRole("button", {
      name: "Save database choice"
    })).toBeDisabled();
    await expect.poll(() => page.evaluate(() => (
      document.documentElement.scrollWidth <= window.innerWidth
    ))).toBe(true);
    await expectUsableIn(page, ".project-settings", at.name);
  }
});

// Runs at 390px. At 960 and 1600px the database choice, the create action and its dialog with no session, one and
// two, and the end are checked in place (their controls usable, no sideways scroll at the end), and Settings and the
// Development page then open afresh at each of them through that width's own navigation.
test("@preview-lifecycle switching to per-session databases restores the ordinary session limit", async ({ page }) => {
  const [width, ...otherWidths] = widthsOf([390, 844], [960, 900], [1600, 900]);
  const viewportWidth = width.width;
  await page.setViewportSize(width);
  await mockLaunchTerminalSocket(page);
  const creation = await mockLaunchSession(page, {
    sessionList: [],
    sharedDevelopmentDatabase: true
  });
  let databaseScope = "project";
  const databaseChoiceRequests: Array<{ body: unknown; method: string }> = [];
  // The owner's settings: only the owner changes the database choice (canEdit) since 800d6daca (Security pass).
  const developmentDatabase = () => ({
    canChange: true,
    canEdit: true,
    managed: true,
    openSessionCount: 0,
    options: {
      project: {
        available: true
      },
      session: {
        available: true
      }
    },
    scope: databaseScope
  });
  await page.route(/\/api(?:\/app\/[^/]+)?\/vibe64\/settings(?:\/(?:development-database|engineering))?(?:\?.*)?$/u, async (route) => {
    const request = route.request();
    if (new URL(request.url()).pathname.endsWith("/engineering")) {
      await fulfillJson(route, { ok: true, engineering: { available: false } });
      return;
    }
    if (new URL(request.url()).pathname.endsWith("/development-database")) {
      // Asserted from the test body below, where a wrong body is shown as the mismatch it is.
      databaseChoiceRequests.push({ body: request.postDataJSON(), method: request.method() });
      databaseScope = "session";
      creation.setSharedDevelopmentDatabase(false);
      await fulfillJson(route, {
        ...developmentDatabase(),
        ok: true
      });
      return;
    }
    await fulfillJson(route, {
      collaboration: {
        available: true,
        canEdit: true,
        choices: {},
        experience: "comfortable",
        explanationStyle: "concise",
        requirements: "",
        responseLength: "concise",
        source: { rootKind: "session-source", sessionId: "session-a" },
        status: "configured",
        tone: "encouraging",
        unavailableReason: ""
      },
      developmentDatabase: developmentDatabase(),
      ok: true,
      promptHints: { canEdit: true, enabled: true }
    });
  });

  await page.goto(`${BASE_URL}${DASHBOARD_PATH}/settings`);
  // A phone or tablet opens a Dashboard page's address on the project side, the chat behind Show chat.
  if (viewportWidth <= 980) {
    await expect(page.getByRole("button", { name: "Show chat", exact: true })).toBeVisible();
  }

  const perSessionDatabase = page.getByRole("radio", {
    name: "A separate database for each session"
  });
  await expect(perSessionDatabase).toBeEnabled();
  await perSessionDatabase.focus();
  await perSessionDatabase.press("Space");
  await expect(perSessionDatabase).toBeChecked();
  const saveDatabase = page.getByRole("button", {
    name: "Save database choice"
  });
  await expect(saveDatabase).toBeEnabled();
  await atOtherWidths(page, otherWidths, async (other) => {
    await expect(perSessionDatabase).toBeChecked();
    await expect(saveDatabase).toBeEnabled();
    await expectUsableIn(page, ".project-settings", other.name);
  });
  await saveDatabase.focus();
  await saveDatabase.press("Enter");
  await expect.poll(() => databaseChoiceRequests).toEqual([{
    body: { allowSharedDatabaseSessions: false, scope: "session" },
    method: "PUT"
  }]);
  await expect.poll(() => databaseScope).toBe("session");

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
  const toolbarCreate = page.locator("button.studio-ai-sessions__create-button:visible");
  for (let expectedCount = 1; expectedCount <= 3; expectedCount += 1) {
    await expect(toolbarCreate).toBeEnabled();
    // The create action and its dialog at other widths, with no session (the empty layout), one and two, as each
    // width's own run used them.
    await atOtherWidths(page, otherWidths, async (other) => {
      await expect(toolbarCreate).toBeEnabled();
      await toolbarCreate.click({ trial: true });
      await expectUsableIn(page, SESSION_AREA, other.name);
    });
    await toolbarCreate.click();
    await atOtherWidths(page, otherWidths, async (other) => {
      await page.getByRole("dialog").locator(".vibe64-assistant-dialog__actions button").last().click({ trial: true });
      await expectUsableIn(page, SESSION_AREA, other.name);
    });
    await submitAssistantSessionDialog(page);
    await expect.poll(() => creation.getSessionCreationRequestCount()).toBe(expectedCount);
    await expect(page.locator(".studio-ai-sessions__tab:visible")).toHaveCount(expectedCount);
  }
  await expect(toolbarCreate).toHaveCount(0);
  expect(creation.getSessionCreationRequestCount()).toBe(3);
  await expect.poll(() => page.evaluate(() => (
    document.documentElement.scrollWidth <= window.innerWidth
  ))).toBe(true);
  await atOtherWidths(page, otherWidths, async (other) => {
    await expect(page.locator(".studio-ai-sessions__tab:visible")).toHaveCount(3);
    await expect(toolbarCreate).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => (
      document.documentElement.scrollWidth <= window.innerWidth
    ))).toBe(true);
    await expectUsableIn(page, SESSION_AREA, other.name);
  });
  // Settings and the Development page open afresh at each other width through its own navigation.
  for (const other of otherWidths) {
    await page.setViewportSize(other);
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/settings`);
    // A phone or tablet opens a Dashboard page's address on the project side, the chat behind Show chat.
    if (other.width <= 980) {
      await expect(page.getByRole("button", { name: "Show chat", exact: true })).toBeVisible();
    }
    await expect(perSessionDatabase).toBeEnabled();
    await expect(perSessionDatabase).toBeChecked();
    // With sessions open, Settings is the shown session's.
    await expectUsableIn(page, SHOWN_SETTINGS, other.name);
    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
    await expect(page.locator(".studio-ai-sessions__tab:visible")).toHaveCount(3);
    await expect(toolbarCreate).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => (
      document.documentElement.scrollWidth <= window.innerWidth
    ))).toBe(true);
    await expectUsableIn(page, SESSION_AREA, other.name);
  }
  expect(creation.getSessionCreationRequestCount()).toBe(3);
});

test("session panel shows loading feedback instead of empty create state while sessions load", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  // The session list answers once the test has checked the loading state.
  const launchSession = await mockLaunchSession(page, {
    holdSessionList: true
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  await expect(page.getByText("Loading sessions.").first()).toBeVisible();
  await expect(page.getByText("Create a session to start preview.")).toHaveCount(0);
  await expect(page.getByRole("button", {
    name: "Create session"
  })).toHaveCount(0);
  await expect(page.getByRole("button", {
    name: "New session"
  })).toHaveCount(0);
  launchSession.openSessionList();

  await expect(page.locator(".vibe64-launch-controls__preview-frame")).toBeVisible();
  await expect(page.getByText("Create a session to start preview.")).toHaveCount(0);
});

// The behaviour is a cold load, which is what the width changes: one page loads Files once, then reloads cold at 390x844
// and again at 1280x577, each with the session reads held.
test("cold Files waits for remembered-session detail", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockLaunchTerminalSocket(page);
  await mockLaunchSession(page, {
    sourceEditorFiles: { "src/App.js": "export const ready = true;\n" }
  });
  await page.route(`${BASE_URL}${SCOPED_API_PREFIX}/vibe64/onboarding?sessionId=${SESSION_ID}`, async (route) => {
    await fulfillJson(route, {
      available: true,
      inspection: { diagnostics: [], state: "ready", templateEligible: false },
      ok: true,
      source: { rootKind: "session-source", sessionId: SESSION_ID },
      templates: []
    });
  });
  const filesUrl = `${BASE_URL}${DASHBOARD_PATH}/files`;
  await page.goto(filesUrl);
  await expect(page.getByLabel("Session source editor")).toBeVisible();

  for (const viewport of widthsOf([390, 844], [1280, 577])) {
    await page.setViewportSize(viewport);
    // The session list names the person's last opened session, so a reload reads it before the session's detail.
    const sessionsUrl = `${BASE_URL}${SCOPED_API_PREFIX}/vibe64/sessions`;
    const sessionReads = new RegExp(`^${escapeRegExp(sessionsUrl)}(?:/${SESSION_ID})?(?:\\?.*)?$`, "u");
    const releaseReads = Promise.withResolvers<void>();
    const heldReads: string[] = [];
    await page.route(sessionReads, async (route) => {
      heldReads.push(route.request().url());
      await releaseReads.promise;
      await route.fallback();
    });
    try {
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect.poll(() => heldReads.some((url) => new URL(url).pathname === new URL(sessionsUrl).pathname)).toBe(true);
      await expect(page).toHaveURL(filesUrl);
      // The session list owns initial loading (Program: sessions/workspaces); the
      // compact layout shows the Project pane, so the chat status is only attached.
      const loading = page.getByText("Loading sessions.", { exact: true });
      await expect(loading).toBeAttached();
      await expect(page.getByLabel("Session source editor")).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`source-tool-pending-${viewport.name}.png`) });

      releaseReads.resolve();
      await expect(page.getByLabel("Session source editor")).toBeVisible();
      await expect(loading).toHaveCount(0);
      await expect(page).toHaveURL(filesUrl);
      await page.screenshot({ path: testInfo.outputPath(`source-tool-ready-${viewport.name}.png`) });
    } finally {
      releaseReads.resolve();
      await page.unroute(sessionReads);
    }
  }
});

test("chat source links open the editor and editor autosaves file changes", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  const sourceEditor = await mockLaunchSession(page, {
    conversationLog: [
      {
        assistant: {
          at: "2026-05-24T00:00:00.000Z",
          role: "assistant",
          text: "Open [src/App.js:2](src/App.js:2) and make the change."
        },
        turnId: "turn-source-link"
      }
    ],
    sourceEditorFiles: {
      ".git/hidden.js": "export const hidden = 'visible needle';\n",
      "dist/bundle.js": "visible needle\n",
      "node_modules/pkg/hidden.js": "export const hidden = 'visible needle';\n",
      "src/App.js": "import { helper } from './utils/really-long-helper-file-name-that-needs-hover';\nconst value = 1;\nconst status = 'ready';\n",
      "src/utils/really-long-helper-file-name-that-needs-hover.js": "export const helper = 'visible needle';\n"
    }
  });
  await page.route(`${BASE_URL}${SCOPED_API_PREFIX}/vibe64/onboarding?sessionId=${SESSION_ID}`, async (route) => {
    await fulfillJson(route, {
      available: true,
      inspection: { diagnostics: [], state: "ready", templateEligible: false },
      ok: true,
      source: { rootKind: "session-source", sessionId: SESSION_ID },
      templates: []
    });
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  await page.getByRole("link", {
    name: "src/App.js:2"
  }).click();

  // Since 7e04d6986 a file link opens through a Files address naming the session on screen;
  // Files then drops the file from the address and keeps the session.
  await expect(page).toHaveURL(`${BASE_URL}${DASHBOARD_PATH}/files?session=${SESSION_ID}`);
  await expect(page.getByLabel("Session source editor")).toBeVisible();
  await expect(page.locator(".vibe64-source-editor__title")).toContainText("App.js");
  await expect(page.locator(".vibe64-source-tree__button--active", {
    hasText: "App.js"
  })).toBeVisible();
  // The root, then the folder the link revealed, which the tree loads as an open folder it reaches (64d7a9b9d).
  await expect.poll(() => sourceEditor.getTreeRequests()).toEqual([
    {
      limit: 20,
      offset: 0,
      path: ""
    },
    {
      limit: 20,
      offset: 0,
      path: "src"
    }
  ]);
  await expect(page.locator(".vibe64-source-tree__button", {
    hasText: "really-long-helper-file-name-that-needs-hover.js"
  })).toHaveCount(0);
  // Source files open on their public interface; Code shows the editor.
  await page.getByRole("button", { name: "Code", exact: true }).click();
  await expect(page.locator(".cm-content")).toContainText("const status = 'ready';");

  await page.getByText("./utils/really-long-helper-file-name-that-needs-hover").click({
    modifiers: ["Control"]
  });
  await expect(page.locator(".vibe64-source-editor__title")).toContainText("really-long-helper-file-name");
  await expect(page.locator(".cm-content")).toContainText("visible needle");

  await page.getByRole("link", {
    name: "src/App.js:2"
  }).click();
  await expect(page.locator(".vibe64-source-editor__title")).toContainText("App.js");
  await page.getByRole("button", { name: "Code", exact: true }).click();

  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+A");
  await page.keyboard.insertText("const value = 2;\n");

  await expect.poll(() => sourceEditor.getSavedText("src/App.js")).toBe("const value = 2;\n");

  await page.getByRole("textbox", {
    name: "Open file"
  }).fill("helper");
  const fastOpenMatch = page.locator(".vibe64-source-editor__matches")
    .getByTitle("src/utils/really-long-helper-file-name-that-needs-hover.js");
  await expect(fastOpenMatch).toBeVisible();
  await fastOpenMatch.click();
  await expect(page.locator(".vibe64-source-editor__title")).toContainText("really-long-helper-file-name");
  await expect(page.locator(".cm-content")).toContainText("visible needle");

  await page.getByRole("tab", {
    name: "Preview"
  }).click();
  await expect(page).toHaveURL(`${BASE_URL}${DEVELOPMENT_PATH}`);
  await expect(page.getByLabel("Session source editor")).toBeHidden();
  await expect(page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app"))
    .toBeVisible();
  await page.getByRole("tab", {
    name: "Dashboard"
  }).click();
  await expect(page).toHaveURL(`${BASE_URL}${DASHBOARD_PATH}/files?session=${SESSION_ID}`);
  await expect(page.getByLabel("Session source editor")).toBeVisible();
  await expect(page.locator(".vibe64-source-editor__title")).toContainText("really-long-helper-file-name");
  await page.getByTitle("Collapse file list").click();
  await expect(page.getByTitle("Show files")).toBeVisible();
  await page.getByTitle("Show files").click();
  await expect(page.locator(".vibe64-source-tree__button--active", {
    hasText: "really-long-helper-file-name"
  })).toBeVisible();

  await page.getByRole("textbox", {
    name: "Find in files"
  }).fill("visible needle");
  await expect(page.getByTitle("src/utils/really-long-helper-file-name-that-needs-hover.js:1:24")).toBeVisible();
  await expect(page.getByText("node_modules/pkg/hidden.js", { exact: true })).toBeVisible();
  await expect(page.getByText("dist/bundle.js", { exact: true })).toBeVisible();
  await expect(page.getByText(".git/hidden.js", { exact: true })).toHaveCount(0);
});

test("source editor refresh reloads the open file and preserves its viewport", async ({ page }) => {
  const originalText = Array.from({ length: 240 }, (_, index) => (
    `const sourceLine${String(index + 1).padStart(3, "0")} = ${index + 1};`
  )).join("\n") + "\n";
  await mockLaunchTerminalSocket(page);
  const sourceEditor = await mockLaunchSession(page, {
    conversationLog: [
      {
        assistant: {
          at: "2026-05-24T00:00:00.000Z",
          role: "assistant",
          text: "Open [src/App.js](src/App.js)."
        },
        turnId: "turn-source-refresh"
      }
    ],
    sourceEditorFiles: {
      "src/App.js": originalText
    }
  });
  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
  await page.getByRole("link", {
    name: "src/App.js"
  }).click();
  await page.getByRole("button", { name: "Code", exact: true }).click();
  const scroller = page.locator(".cm-scroller");
  await scroller.evaluate((element) => {
    element.scrollTop = 1800;
  });
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(1_000);
  const viewport = await scroller.evaluate((element) => {
    const scrollerBounds = element.getBoundingClientRect();
    const visibleLines = [...element.querySelectorAll(".cm-line")].filter((line) => {
      const lineBounds = line.getBoundingClientRect();
      return lineBounds.bottom > scrollerBounds.top && lineBounds.top < scrollerBounds.bottom;
    });
    return {
      line: visibleLines[Math.floor(visibleLines.length / 2)]?.textContent || "",
      scrollTop: element.scrollTop
    };
  });
  expect(viewport.line).toMatch(/^const sourceLine\d{3} = \d+;$/u);

  const changedLine = viewport.line.replace(";", " + 1;");
  sourceEditor.setText(
    "src/App.js",
    `const insertedAboveViewport = true;\n${originalText.replace(viewport.line, changedLine)}`
  );
  await page.getByTitle("Refresh files").click();

  await expect(page.locator(".cm-content")).toContainText(changedLine);
  await expect.poll(async () => (
    await scroller.evaluate((element) => element.scrollTop) - viewport.scrollTop
  )).toBeGreaterThan(5);
  expect(await scroller.evaluate((element) => element.scrollTop) - viewport.scrollTop).toBeLessThan(50);
  expect(sourceEditor.getTreeRequests().length).toBeGreaterThan(1);
});

test("source explanations keep live progress compact and answers above the follow-up composer", async ({ page }) => {
  const sourcePath = "src/pages/home/receivals/[recordId]/edit.vue";
  const sourceRoot = `${sessionRuntimeRoot(SESSION_ID)}/source`;
  const finalText = [
    "## Brief Summary",
    `[${sourcePath}](<${sourceRoot}/${sourcePath}:1>) is the edit screen wiring for an existing receival.`,
    "",
    "It configures the shared CRUD runtime and passes lookup helpers into the receival form.",
    "",
    "Readable closing line above the follow-up composer."
  ].join("\n");
  await mockLaunchTerminalSocket(page);
  await mockLaunchSession(page, {
    conversationLog: [
      {
        assistant: {
          at: "2026-05-24T00:00:00.000Z",
          role: "assistant",
          text: `Open [${sourcePath}:1](${sourcePath}:1) and explain it.`
        },
        turnId: "turn-source-explanation-link"
      }
    ],
    sourceEditorFiles: {
      [sourcePath]: "<template><ReceivalForm /></template>\n<script setup>\nconst recordId = '42';\n</script>\n"
    },
    sourceExplanationResponses: [
      (payload) => [
        {
          assistantMessageId: payload.assistantMessageId,
          type: "source-explanation.started",
          userMessageId: payload.userMessageId
        },
        {
          messageId: payload.assistantMessageId,
          role: "assistant",
          status: "thinking",
          text: "I'll read the project guidance and adjacent generated CRUD files first.",
          type: "source-explanation.message"
        }
      ],
      (payload) => [
        {
          assistantMessageId: payload.assistantMessageId,
          type: "source-explanation.started",
          userMessageId: payload.userMessageId
        },
        {
          explanation: sourceEditorExplanationPayload(payload, finalText),
          type: "source-explanation.finished"
        }
      ]
    ]
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  await openSessionDashboardTool(page, "Files");
  await page.getByRole("textbox", {
    name: "Open file"
  }).fill("edit.vue");
  await page.locator(".vibe64-source-editor__matches").getByTitle(sourcePath).click();
  await expect(page.locator(".vibe64-source-editor__title")).toContainText("edit.vue");
  await page.getByRole("button", { name: "Code", exact: true }).click();

  await page.getByRole("button", {
    name: "Explain"
  }).click();

  const panel = page.getByLabel("Source explanation");
  const thinkingDetail = panel.locator(".vibe64-source-explanation__thinking-detail", {
    hasText: "I'll read the project guidance"
  });
  await expect(thinkingDetail).toBeVisible();
  const status = panel.locator(".vibe64-source-explanation__status", {
    hasText: "Thinking…"
  });
  await expect(status).toBeVisible();
  await expect(status.locator(".vibe64-source-explanation__status-mark")).toBeVisible();
  await page.getByTitle("Collapse explanation").click();
  await expect(page.getByTitle("Show explanation")).toBeVisible();
  await page.getByTitle("Show explanation").click();
  await expect(panel).toBeVisible();
  const statusFontSize = await thinkingDetail.locator(".studio-long-text-review__paragraph").evaluate((element) => (
    Number.parseFloat(getComputedStyle(element).fontSize)
  ));
  expect(statusFontSize).toBeLessThanOrEqual(13);

  await page.getByRole("button", {
    name: "Explain"
  }).click();

  const sourceLink = panel.getByRole("link", {
    name: sourcePath
  });
  await expect(sourceLink).toBeVisible();
  await expect(panel.getByText("Readable closing line above the follow-up composer.")).toBeVisible();

  const geometry = await panel.evaluate((element) => {
    const answer = element.querySelector(".vibe64-source-explanation__thread");
    const followup = element.querySelector(".vibe64-source-explanation__followup");
    const closingLine = Array.from(element.querySelectorAll(".studio-long-text-review__paragraph"))
      .find((node) => node.textContent?.includes("Readable closing line above the follow-up composer."));
    if (!answer || !followup || !closingLine) {
      throw new Error("Missing explanation layout element.");
    }
    return {
      closingBottom: closingLine.getBoundingClientRect().bottom,
      followupTop: followup.getBoundingClientRect().top,
      threadBottom: answer.getBoundingClientRect().bottom
    };
  });
  expect(geometry.closingBottom).toBeLessThanOrEqual(geometry.followupTop - 1);
  expect(geometry.threadBottom).toBeLessThanOrEqual(geometry.followupTop - 1);

  const followupBox = panel.getByRole("textbox", {
    name: "Ask about this explanation"
  });
  const explanationComposerBottomGap = await panel.locator(".vibe64-source-explanation__followup").evaluate((element) => (
    window.innerHeight - element.getBoundingClientRect().bottom
  ));
  expect(explanationComposerBottomGap).toBeLessThanOrEqual(3);
  await followupBox.fill("first line");
  await followupBox.press("Enter");
  await followupBox.pressSequentially("second line");
  await expect(followupBox).toHaveValue("first line\nsecond line");

  await sourceLink.click();
  await expect(page.locator(".vibe64-source-editor__title")).toContainText("edit.vue");
});

test("conversation messages render pipe tables", async ({ page }) => {
  await mockLaunchTerminalSocket(page);
  await mockLaunchSession(page, {
    conversationLog: [
      {
        assistant: {
          at: "2026-05-24T00:00:00.000Z",
          role: "assistant",
          text: "| Table | Rows | Role | | --- | ---: | --- | | users | 3 | JSKIT user mirror for Supabase identities. | | assistant_config | 0 | Per-surface assistant config. |"
        },
        turnId: "turn-table"
      }
    ]
  });

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  const table = page.locator(".studio-long-text-review__table");
  await expect(table).toBeVisible();
  await expect(table.getByRole("columnheader", {
    name: "Table"
  })).toBeVisible();
  await expect(table.getByRole("columnheader", {
    name: "Rows"
  })).toBeVisible();
  await expect(table.getByRole("cell", {
    name: "JSKIT user mirror for Supabase identities."
  })).toBeVisible();
  await expect(table.getByRole("cell", {
    name: "Per-surface assistant config."
  })).toBeVisible();

  const numericCellAlign = await table.getByRole("cell", {
    name: "3"
  }).evaluate((element) => getComputedStyle(element).textAlign);
  expect(numericCellAlign).toBe("right");
});

test("@preview-lifecycle long-running output stays hidden until opened and takes over mobile", async ({ page }) => {
  await page.setViewportSize({
    height: 844,
    width: 390
  });
  await mockLaunchTerminalSocket(page);
  await mockLaunchSession(page);

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
  await page.getByRole("button", { name: "Show project" }).click();

  const terminal = page.locator(".vibe64-launch-controls__terminal--embedded");
  const terminalHost = terminal.locator(".vibe64-terminal-surface__host");
  await expect(terminal).toHaveCount(0);
  await page.getByRole("button", { name: "Show preview controls" }).click();
  const showOutput = page.getByRole("button", { name: "Show run output" });
  await expect(showOutput).toBeVisible();

  const bodyOverflowBefore = await page.locator("body").evaluate((element) => element.style.overflow);
  await expect.poll(() => page.locator("#app").evaluate((element) => element.inert)).toBe(false);

  await showOutput.click();

  const takeover = page.getByRole("dialog");
  await expect(takeover).toBeVisible();
  await expect(takeover).toHaveAttribute("aria-modal", "true");
  await expect(terminalHost).toBeVisible();
  await expect(terminal).toContainText("ready");
  await expect(terminal.getByRole("button", { name: "Copy" })).toBeVisible();
  await expect.poll(() => page.locator("body").evaluate((element) => element.style.overflow)).toBe("hidden");
  await expect.poll(() => page.locator("#app").evaluate((element) => element.inert)).toBe(true);
  await expect.poll(() => takeover.evaluate((element) => element.contains(document.activeElement))).toBe(true);

  const takeoverFocusable = takeover.locator(
    "button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])"
  );
  await takeoverFocusable.last().focus();
  await page.keyboard.press("Tab");
  await expect.poll(() => takeover.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await takeoverFocusable.first().focus();
  await page.keyboard.press("Shift+Tab");
  await expect.poll(() => takeover.evaluate((element) => element.contains(document.activeElement))).toBe(true);

  const terminalInput = terminal.locator(".xterm-helper-textarea");
  await terminalInput.focus();
  await terminalInput.pressSequentially("status");
  await terminalInput.press("Enter");
  await expect.poll(() => page.evaluate(() => {
    const payloads = (window as typeof window & { __vibe64LaunchTerminalMessages?: string[] })
      .__vibe64LaunchTerminalMessages || [];
    return payloads.flatMap((payload) => {
      try {
        const parsed = JSON.parse(payload) as { data?: string; type?: string };
        return parsed.type === "input" ? [String(parsed.data || "")] : [];
      } catch {
        return [];
      }
    }).join("");
  })).toContain("status\r");
  const expandedBox = await terminal.boundingBox();
  expect(expandedBox?.x).toBe(0);
  expect(expandedBox?.y).toBe(0);
  expect(expandedBox?.width).toBe(390);
  expect(expandedBox?.height).toBe(844);

  await terminal.getByRole("button", { name: "Close" }).click();

  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(terminal).toHaveCount(0);
  await page.getByRole("button", { name: "Show preview controls" }).click();
  await expect(showOutput).toBeVisible();
  await expect.poll(() => page.locator("#app").evaluate((element) => element.inert)).toBe(false);
  await expect.poll(() => page.locator("body").evaluate((element) => element.style.overflow)).toBe(bodyOverflowBefore);
});

for (const desktopWidth of [960, 1600]) {
  test(`@preview-lifecycle long-running output is an on-demand desktop dock at ${desktopWidth}px`, async ({ page }) => {
    await page.setViewportSize({
      height: 900,
      width: desktopWidth
    });
    await mockLaunchTerminalSocket(page);
    await mockLaunchSession(page);

    await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
    if (desktopWidth === 960) {
      const showProject = page.getByRole("button", { name: "Show project" });
      await expect(showProject).toBeVisible();
      await showProject.click();
    }

    const preview = page.locator(".vibe64-launch-controls__preview");
    const previewFrame = page.locator(".vibe64-launch-controls__preview-frame");
    const terminal = page.locator(".vibe64-launch-controls__terminal--embedded");
    const terminalHost = terminal.locator(".vibe64-terminal-surface__host");
    const showPreviewControls = page.getByRole("button", { name: "Show preview controls" });
    if (await showPreviewControls.isVisible()) {
      await showPreviewControls.click();
    }
    const showOutput = page.getByRole("button", { name: "Show run output" });
    const readPreviewGeometry = () => preview.evaluate((element) => {
      const frame = element.querySelector(".vibe64-launch-controls__preview-frame");
      const previewBox = element.getBoundingClientRect();
      const frameBox = frame?.getBoundingClientRect();
      return {
        frame: frameBox ? {
          height: frameBox.height,
          width: frameBox.width,
          x: frameBox.x,
          y: frameBox.y
        } : null,
        preview: {
          height: previewBox.height,
          width: previewBox.width,
          x: previewBox.x,
          y: previewBox.y
        }
      };
    });
    const previewReceivesPointerAtCenter = () => previewFrame.evaluate((frame) => {
      const box = frame.getBoundingClientRect();
      return document.elementFromPoint(
        box.left + (box.width / 2),
        box.top + (box.height / 2)
      ) === frame;
    });

    await expect(page.frameLocator(".vibe64-launch-controls__preview-frame").getByText("Preview app"))
      .toBeVisible();
    await expect(terminal).toHaveCount(0);
    await expect(showOutput).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    const previewGeometry = await readPreviewGeometry();
    expect(await previewReceivesPointerAtCenter()).toBe(true);

    await showOutput.click();

    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(terminalHost).toBeVisible();
    await expect(terminal.locator(".xterm")).toHaveCount(1);
    await expect(terminal).toHaveCount(1);
    await expect(terminal).toContainText("ready");
    const expandedBox = await terminal.boundingBox();
    const terminalHeaderBox = await terminal.locator(".vibe64-terminal-surface__header").boundingBox();
    const appBarBox = await page.getByTestId("jskit-shell-app-bar").boundingBox();
    expect(expandedBox).not.toBeNull();
    expect(terminalHeaderBox).not.toBeNull();
    expect(appBarBox).not.toBeNull();
    expect(terminalHeaderBox!.y).toBeGreaterThanOrEqual(appBarBox!.y + appBarBox!.height);
    expect(expandedBox!.height).toBeGreaterThan(320);
    expect(expandedBox!.height).toBeLessThanOrEqual(previewGeometry.preview.height);
    expect(expandedBox!.x).toBeGreaterThan(previewGeometry.preview.x);
    expect(await readPreviewGeometry()).toEqual(previewGeometry);

    await terminal.getByRole("button", { name: "Close" }).click();

    await expect(terminal).toHaveCount(0);
    if (await showPreviewControls.isVisible()) {
      await showPreviewControls.click();
    }
    await expect(showOutput).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(await readPreviewGeometry()).toEqual(previewGeometry);
    expect(await previewReceivesPointerAtCenter()).toBe(true);

    await showOutput.click();
    await expect(terminal).toContainText("ready");
  });
}

test("@preview-lifecycle long-running output errors do not push the terminal host down", async ({ page }) => {
  await mockLaunchTerminalSocket(page, {
    heldTerminalEvent: { error: "Terminal session not found." }
  });
  await mockLaunchSession(page);

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);
  const terminal = page.locator(".vibe64-launch-controls__terminal--embedded");
  await page.getByRole("button", { name: "Show run output" }).click();

  const terminalHost = terminal.locator(".vibe64-terminal-surface__host");
  const subtitle = terminal.locator(".vibe64-terminal-surface__subtitle");
  await expect(terminalHost).toBeVisible();
  await expect(terminal).toContainText("ready");
  // The subtitle's line is there, empty, before the run ends.
  await expect(subtitle).toHaveAttribute("aria-hidden", "true");
  const hostTopBefore = await terminalHost.evaluate((element) => element.getBoundingClientRect().top);

  // The stream answers that its run is gone: the output stays, saying the run ended (26ebd9018), and nothing moves.
  await releaseTerminalEvent(page);
  await expect(subtitle).toHaveText("The run ended. Its output is what was kept.");
  const hostTopAfter = await terminalHost.evaluate((element) => element.getBoundingClientRect().top);

  expect(Math.abs(hostTopAfter - hostTopBefore)).toBeLessThan(1);
});

test("@preview-lifecycle an opened long-running output stays open after the launch exits", async ({ page }) => {
  await mockLaunchTerminalSocket(page, {
    heldTerminalEvent: { exitCode: 1 }
  });
  await mockLaunchSession(page);

  await page.goto(`${BASE_URL}${DEVELOPMENT_PATH}`);

  const terminal = page.locator(".vibe64-launch-controls__terminal--embedded");
  const exited = page.getByText("Exited with code 1", { exact: true });
  await expect(terminal).toHaveCount(0);
  await page.getByRole("button", { name: "Show run output" }).click();
  const terminalHost = terminal.locator(".vibe64-terminal-surface__host");
  await expect(terminalHost).toBeVisible();
  await expect(terminal).toContainText("ready");
  await expect(exited).toHaveCount(0);
  const hostHeightBefore = await terminalHost.evaluate((element) => element.getBoundingClientRect().height);

  await releaseTerminalEvent(page);
  await expect(exited).toBeVisible();
  await expect(terminal).toBeVisible();
  const hostHeightAfter = await terminalHost.evaluate((element) => element.getBoundingClientRect().height);

  expect(hostHeightBefore).toBeGreaterThan(320);
  expect(hostHeightAfter).toBeGreaterThan(320);
  expect(Math.abs(hostHeightAfter - hostHeightBefore)).toBeLessThan(1);
});


async function publishChatSessionChange(page: Page, payload: Record<string, unknown>) {
  await page.evaluate((change) => {
    const app = (document.querySelector("#app") as unknown as {
      __vue_app__: { _context: { provides: Record<string, {
        onevent(packet: { data: unknown[] }): void;
      }> } };
    }).__vue_app__;
    // The server sends a change in full to the session's viewers and its
    // summary to the project's pages; this page is both.
    for (const event of ["vibe64.session.changed", "vibe64.session.summary.changed"]) {
      app._context.provides["jskit.realtime.runtime.client.socket"].onevent({ data: [event, change] });
    }
  }, payload);
}

const conversationServers: Awaited<ReturnType<typeof assistantStatusServer>>[] = [];
test.afterEach(async () => {
  await Promise.all(conversationServers.splice(0).map((server) => server.close()));
});

// The page's HTTP stays mocked; the chat itself uses the real conversation
// owner and Socket.IO transport, served for this exact session.
async function realConversation(page: Page, session: Record<string, unknown> = sessionPayload()) {
  const server = await assistantStatusServer({ session });
  conversationServers.push(server);
  await relayConversation(page, server);
  return server;
}

// A mocked answer the test holds until it has seen the state in between: pass() waits while the gate is closed,
// open() lets every waiting and later answer through, close() holds the next ones again.
function answerGate(initiallyOpen: boolean) {
  let opened = initiallyOpen;
  const waiting: Array<() => void> = [];
  return {
    pass: () => opened ? Promise.resolve() : new Promise<void>((resolve) => { waiting.push(resolve); }),
    open() {
      opened = true;
      for (const resolve of waiting.splice(0)) resolve();
    },
    close() {
      opened = false;
    }
  };
}

async function mockLaunchSession(page: Page, {
  agentTerminalControlOutcomes = [],
  assistantAccess = PERSONAL_ASSISTANT_ACCESS,
  assistantCatalog = assistantCatalogPayload(),
  attachmentUploadOutcomes = [],
  holdAttachmentUploads = false,
  conversationLog = [],
  initialLaunchStatus = null,
  launchStatusSequence = null,
  holdLaunchStarts = false,
  previewBootstrapToken = "",
  previewIdentity = null,
  previewIdentityExchange = null,
  holdPreviewIdentityExchanges = false,
  previewModuleFailureCount = 0,
  holdPreviewResponses = false,
  holdPreviewModule = false,
  session = sessionPayload(),
  sessionList = null,
  sourceEditorFiles = null,
  sourceExplanationResponses = [],
  sessionCreationDeferred = false,
  sessionCreationOutcomes = [],
  holdSessionList = false,
  sharedDevelopmentDatabase = false,
  temporaryCreates = null,
  aiTaskStarts = null,
  realChat = conversationLog.length > 0
}: {
  agentTerminalControlOutcomes?: Array<"failure" | "success">;
  assistantAccess?: Record<string, unknown>;
  assistantCatalog?: ReturnType<typeof assistantCatalogPayload>;
  attachmentUploadOutcomes?: Array<"failure" | "success">;
  holdAttachmentUploads?: boolean;
  conversationLog?: unknown[];
  initialLaunchStatus?: ReturnType<typeof launchStatusPayload> | null;
  launchStatusSequence?: unknown[] | null;
  // Each Preview start answers once the test calls openLaunchStarts().
  holdLaunchStarts?: boolean;
  previewBootstrapToken?: string;
  previewIdentity?: Record<string, unknown> | null;
  previewIdentityExchange?: ((selection: PreviewIdentitySelection) => PreviewIdentityExchangeResult) | null;
  // Each identity exchange answers once the test calls openPreviewIdentityExchanges().
  holdPreviewIdentityExchanges?: boolean;
  previewModuleFailureCount?: number;
  // Each preview page answers once the test calls openPreviewResponses(); closePreviewResponses() holds the next ones.
  holdPreviewResponses?: boolean;
  // The app's late module answers once the test calls openPreviewModule().
  holdPreviewModule?: boolean;
  session?: ReturnType<typeof sessionPayload>;
  sessionList?: ReturnType<typeof sessionPayload>[] | null;
  sourceEditorFiles?: Record<string, string> | null;
  sourceExplanationResponses?: SourceExplanationResponse[];
  sessionCreationDeferred?: boolean;
  sessionCreationOutcomes?: Array<"failure" | "success">;
  // The session list answers once the test calls openSessionList().
  holdSessionList?: boolean;
  sharedDevelopmentDatabase?: boolean;
  temporaryCreates?: Record<string, unknown>[] | null;
  // AI task starts; each is refused, so the page stays where it was.
  aiTaskStarts?: Record<string, unknown>[] | null;
  // Serve the chat from the real conversation owner (needed to show or send messages).
  realChat?: boolean;
} = {}) {
  let listedSessions = Array.isArray(sessionList) ? [...sessionList] : [session];
  const sourceEditor = sourceEditorFiles ? createSourceEditorMock(sourceEditorFiles) : null;
  const queuedSourceExplanationResponses = [...sourceExplanationResponses];
  const launchStartPayloads: unknown[] = [];
  const previewIdentityGrants = new Map<string, PreviewIdentitySelection>();
  const previewIdentitySelections: PreviewIdentitySelection[] = [];
  const agentTerminalControlPayloads: Record<string, unknown>[] = [];
  const attachmentDeletes: string[] = [];
  const attachmentUploads: AttachmentUpload[] = [];
  const queuedAgentTerminalControlOutcomes = [...agentTerminalControlOutcomes];
  const queuedAttachmentUploadOutcomes = [...attachmentUploadOutcomes];
  const sequencedLaunchStatuses = Array.isArray(launchStatusSequence) ? launchStatusSequence : [];
  const queuedSessionCreationOutcomes = [...sessionCreationOutcomes];
  const sessionCreationReleases: Array<() => void> = [];
  // With holdAttachmentUploads, each upload waits for releaseAttachmentUpload(); a release before the upload
  // arrives lets the next one through.
  const heldAttachmentUploads: Array<() => void> = [];
  let releasedAttachmentUploads = 0;
  const launchStartGate = answerGate(!holdLaunchStarts);
  const previewIdentityExchangeGate = answerGate(!holdPreviewIdentityExchanges);
  const previewResponseGate = answerGate(!holdPreviewResponses);
  const previewModuleGate = answerGate(!holdPreviewModule);
  const sessionListGate = answerGate(!holdSessionList);
  let launchStarted = sequencedLaunchStatuses.length > 0
    ? Boolean((sequencedLaunchStatuses[0] as { activeTerminal?: unknown })?.activeTerminal)
    : !initialLaunchStatus || Boolean(initialLaunchStatus.activeTerminal);
  let initialLaunchStatusActive = true;
  let launchStatusReadCount = 0;
  let launchStatusSequenceIndex = 0;
  let previewLoadCount = 0;
  let previewModuleCompleted = false;
  let previewModuleRequestCount = 0;
  let previewIdentityGrantSequence = 0;
  let sessionCreationRequestCount = 0;
  const previewServer = previewBootstrapToken
    ? await startPreviewAppServer({
        bootstrapToken: previewBootstrapToken,
        targetOrigin: new URL(TARGET_APP_URL).origin
      })
    : null;
  const proxyAppUrl = previewServer?.href || PROXY_APP_URL;
  const previewHref = previewBootstrapToken
    ? `${proxyAppUrl}?vibe64_preview_token=${encodeURIComponent(previewBootstrapToken)}`
    : proxyAppUrl;
  function currentLaunchStatus() {
    if (sequencedLaunchStatuses.length > 0 && !launchStarted) {
      const index = Math.min(launchStatusSequenceIndex, sequencedLaunchStatuses.length - 1);
      launchStatusSequenceIndex += 1;
      return sequencedLaunchStatuses[index];
    }
    if (initialLaunchStatusActive && initialLaunchStatus) {
      return initialLaunchStatus;
    }
    return launchStatusPayload(launchStarted
      ? { previewHref, previewIdentity }
      : {
          activeTerminal: null,
          previewHref,
          previewIdentity
        });
  }
  function sessionForRequest(pathname: string) {
    const requestedSessionId = decodeURIComponent(pathname.split("/").at(-1) || "");
    if (session.sessionId === requestedSessionId) {
      return session;
    }
    return listedSessions.find((item) => item.sessionId === requestedSessionId) || session;
  }
  async function waitForSessionCreationRelease() {
    if (!sessionCreationDeferred) {
      return;
    }
    await new Promise<void>((resolve) => {
      sessionCreationReleases.push(resolve);
    });
  }
  let sharedDevelopmentDatabaseActive = sharedDevelopmentDatabase;
  function currentSessionCreationPolicy() {
    const openSessionCount = listedSessions.filter((item) => item.status !== "archived").length;
    const maxOpenSessions = sharedDevelopmentDatabaseActive ? 1 : 3;
    const canCreate = openSessionCount < maxOpenSessions;
    return {
      creation: {
        canCreate,
        mode: "direct",
        showCreateAction: sharedDevelopmentDatabaseActive ? canCreate : true,
        ...(!canCreate
          ? {
              disabledReason: sharedDevelopmentDatabaseActive
                ? "This project shares one development database. Archive its open session before creating another."
                : "Studio allows up to 3 open sessions. Archive one before creating another."
            }
          : {})
      },
      limits: {
        maxOpenSessions,
        openSessionCount
      }
    };
  }
  await mockProjectGateReady(page);
  await page.route("**/vibe64/onboarding?*", async (route) => {
    await fulfillJson(route, {
      ok: true,
      inspection: { state: "ready" },
      templates: []
    });
  });
  await page.route(
    /\/api(?:\/app\/[^/]+)?\/vibe64\/assistants\/capabilities(?:\?.*)?$/u,
    async (route) => {
      await fulfillJson(route, assistantCatalog);
    }
  );
  await page.route(/\/api(?:\/app\/[^/]+)?\/vibe64\/sessions(?:\/.*)?(?:\?.*)?$/u, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    if (method === "POST" && url.pathname.endsWith("/vibe64/sessions")) {
      sessionCreationRequestCount += 1;
      const policy = currentSessionCreationPolicy();
      if (policy.creation.canCreate !== true) {
        await fulfillJson(route, {
          code: "vibe64_session_creation_limit",
          error: policy.creation.disabledReason,
          ok: false
        }, {
          status: 409
        });
        return;
      }
      await waitForSessionCreationRelease();
      const outcome = queuedSessionCreationOutcomes.shift() || "success";
      if (outcome === "failure") {
        await fulfillJson(route, {
          code: "vibe64_session_create_test_failure",
          error: "Session creation failed for this test.",
          ok: false
        }, {
          status: 500
        });
        return;
      }
      const createdSession = sessionPayload({
        sessionId: `session-created-${sessionCreationRequestCount}`,
        sessionName: `Created ${sessionCreationRequestCount}`
      });
      listedSessions = [...listedSessions, createdSession];
      await fulfillJson(route, {
        ...currentSessionCreationPolicy(),
        ok: true,
        ...createdSession
      });
      return;
    }
    if (method === "POST" && /\/sessions\/[^/]+\/archive$/u.test(url.pathname)) {
      const archivedSessionId = decodeURIComponent(url.pathname.split("/").at(-2) || "");
      listedSessions = listedSessions.map((item) => (
        item.sessionId === archivedSessionId
          ? {
              ...item,
              status: "archived"
            }
          : item
      ));
      await fulfillJson(route, {
        ok: true,
        sessionId: archivedSessionId,
        status: "archived"
      });
      return;
    }
    if (method === "GET" && url.pathname.endsWith("/outputs")) {
      launchStatusReadCount += 1;
      await fulfillJson(route, currentLaunchStatus());
      return;
    }
    if (method === "POST" && url.pathname.endsWith("/output-runs")) {
      launchStartPayloads.push(request.postDataJSON());
      await launchStartGate.pass();
      initialLaunchStatusActive = false;
      launchStarted = true;
      await fulfillJson(route, {
        ok: true,
        ...launchStatusPayload({ previewHref, previewIdentity }).activeTerminal
      });
      return;
    }
    if (method === "POST" && url.pathname.endsWith("/preview-identity")) {
      const requestedIdentity = normalizePreviewIdentitySelection(
        request.postDataJSON(),
        previewIdentity
      );
      const grant = `preview-identity-grant-${++previewIdentityGrantSequence}`;
      previewIdentityGrants.set(grant, requestedIdentity);
      previewIdentitySelections.push(requestedIdentity);
      await fulfillJson(route, {
        grant,
        ok: true,
        requestedIdentity
      });
      return;
    }
    if (method === "POST" && /\/output-runs\/[^/]+\/stop$/u.test(url.pathname)) {
      initialLaunchStatusActive = false;
      launchStarted = false;
      await fulfillJson(route, {
        id: "server-launch-terminal",
        ok: true,
        running: false,
        status: "exited"
      });
      return;
    }
    if (method === "GET" && url.pathname.endsWith("/conversation-log")) {
      await fulfillJson(route, {
        conversationLog,
        ok: true,
        sessionId: decodeURIComponent(url.pathname.split("/").at(-2) || "")
      });
      return;
    }
    if (method === "GET" && url.pathname.endsWith("/assistant-access")) {
      await fulfillJson(route, assistantAccess);
      return;
    }
    if (aiTaskStarts && method === "POST" && url.pathname.endsWith("/ai-tasks")) {
      aiTaskStarts.push(request.postDataJSON() as Record<string, unknown>);
      await fulfillJson(route, { ok: false, error: "This fixture runs no AI tasks." }, { status: 409 });
      return;
    }
    if (temporaryCreates && method === "POST" && url.pathname.endsWith("/temporary-conversations")) {
      const body = request.postDataJSON() as Record<string, unknown>;
      temporaryCreates.push(body);
      await fulfillJson(route, { ok: true, conversationId: body.conversationId, number: temporaryCreates.length });
      return;
    }
    if (
      method === "POST" &&
      /\/agent-terminal\/[^/]+\/control\/text$/u.test(url.pathname)
    ) {
      const payload = request.postDataJSON() as Record<string, unknown>;
      agentTerminalControlPayloads.push(payload);
      if (queuedAgentTerminalControlOutcomes.shift() === "failure") {
        await fulfillJson(route, {
          error: "The test terminal rejected the attachment path.",
          ok: false
        }, {
          status: 503
        });
        return;
      }
      await fulfillJson(route, {
        ok: true
      });
      return;
    }
    if (method === "DELETE" && /\/agent-attachments\/[^/]+$/u.test(url.pathname)) {
      attachmentDeletes.push(decodeURIComponent(url.pathname.split("/").at(-1) || ""));
      await fulfillJson(route, {
        ok: true
      });
      return;
    }
    if (method === "POST" && url.pathname.endsWith("/agent-attachments")) {
      const attachment = await readMultipartAttachment(request);
      attachmentUploads.push(attachment);
      if (holdAttachmentUploads && releasedAttachmentUploads > 0) {
        releasedAttachmentUploads -= 1;
      } else if (holdAttachmentUploads) {
        await new Promise<void>((resolve) => {
          heldAttachmentUploads.push(resolve);
        });
      }
      if (queuedAttachmentUploadOutcomes.shift() === "failure") {
        await fulfillJson(route, {
          errors: [{
            code: "vibe64_agent_attachment_upload_failed",
            message: "The test upload failed before retry."
          }],
          ok: false
        }, {
          status: 503
        });
        return;
      }
      await fulfillJson(route, {
        attachmentId: `attachment-${attachmentUploads.length}`,
        contentType: attachment.contentType,
        expiresInMs: 300_000,
        fileName: attachment.fileName,
        ok: true,
        path: `/tmp/vibe64-attachments/${attachment.fileName}`,
        size: attachment.bytes.length
      });
      return;
    }
    if (method === "GET" && url.pathname.endsWith(`/sessions/${SESSION_ID}/files`)) {
      await fulfillJson(route, { ok: true, areas: ["repo"] });
      return;
    }
    // Since 7e04d6986 a chat file link asks the server where the file is before Files opens it.
    if (sourceEditor && method === "GET" && url.pathname.endsWith(`/sessions/${SESSION_ID}/files/locate`)) {
      const answer = sourceEditor.locate(url.searchParams.get("path") || "");
      await fulfillJson(route, answer.body, { status: answer.status });
      return;
    }
    if (sourceEditor && method === "GET" && url.pathname.endsWith("/source-editor/tree")) {
      await fulfillJson(route, sourceEditor.readTree({
        limit: Number(url.searchParams.get("limit") || 20),
        offset: Number(url.searchParams.get("offset") || 0),
        path: url.searchParams.get("path") || ""
      }));
      return;
    }
    if (sourceEditor && method === "GET" && url.pathname.endsWith("/source-editor/changes/stream")) {
      await route.fulfill({
        body: [
          "retry: 60000",
          "event: vibe64.source-editor.sync.ready",
          `data: ${JSON.stringify({
            path: url.searchParams.get("path") || "",
            sessionId: SESSION_ID
          })}`,
          ""
        ].join("\n"),
        contentType: "text/event-stream; charset=utf-8",
        status: 200
      });
      return;
    }
    if (sourceEditor && method === "GET" && url.pathname.endsWith("/source-editor/files")) {
      await fulfillJson(route, sourceEditor.listFiles(url.searchParams.get("q") || ""));
      return;
    }
    if (sourceEditor && method === "GET" && url.pathname.endsWith("/source-editor/search")) {
      await fulfillJson(route, sourceEditor.search(url.searchParams.get("q") || ""));
      return;
    }
    if (sourceEditor && method === "POST" && url.pathname.endsWith("/source-editor/resolve-path")) {
      await fulfillJson(route, sourceEditor.resolvePath(request.postDataJSON()));
      return;
    }
    if (sourceEditor && method === "GET" && url.pathname.endsWith("/source-editor/file")) {
      await fulfillJson(route, sourceEditor.readFile(url.searchParams.get("path") || ""));
      return;
    }
    if (sourceEditor && method === "POST" && url.pathname.endsWith("/source-editor/file")) {
      await fulfillJson(route, sourceEditor.saveFile({ path: request.postDataJSON().path, text: "" }));
      return;
    }
    if (sourceEditor && method === "PUT" && url.pathname.endsWith("/source-editor/file")) {
      await fulfillJson(route, sourceEditor.saveFile(request.postDataJSON()));
      return;
    }
    if (sourceEditor && method === "POST" && url.pathname.endsWith("/source-editor/explanations/stream")) {
      const payload = request.postDataJSON() as SourceExplanationPayload;
      const response = queuedSourceExplanationResponses.shift();
      const events = typeof response === "function" ? response(payload) : response;
      await fulfillNdjson(route, Array.isArray(events) ? events : [
        {
          explanation: sourceEditorExplanationPayload(payload, "Source explanation complete."),
          type: "source-explanation.finished"
        }
      ]);
      return;
    }
    if (method === "GET" && /\/sessions\/[^/]+$/u.test(url.pathname)) {
      await fulfillJson(route, {
        ok: true,
        ...sessionForRequest(url.pathname)
      });
      return;
    }
    await sessionListGate.pass();
    await fulfillJson(route, {
      ...currentSessionCreationPolicy(),
      ok: true,
      sessions: listedSessions.filter((item) => item.status !== "archived")
    });
  });
  if (!previewServer) {
    await page.route("http://127.0.0.1:49000/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === "/vibe64-test-late-module.js") {
        previewModuleRequestCount += 1;
        if (previewModuleRequestCount <= previewModuleFailureCount) {
          await route.fulfill({
            body: "Application module failed to load.",
            contentType: "text/plain",
            status: 502
          });
          return;
        }
        await previewModuleGate.pass();
        previewModuleCompleted = true;
        await route.fulfill({
          body: "window.__vibe64TestModuleLoaded = true;",
          contentType: "application/javascript"
        });
        return;
      }
      if (request.method() === "POST" && url.pathname === PREVIEW_IDENTITY_CONTROL_PATH) {
        const grant = String((request.postDataJSON() as { grant?: string })?.grant || "");
        const selection = previewIdentityGrants.get(grant);
        if (!selection) {
          await fulfillJson(route, {
            code: "vibe64_preview_identity_grant_invalid",
            error: "Preview identity grant is missing or invalid.",
            ok: false
          }, {
            status: 403
          });
          return;
        }
        previewIdentityGrants.delete(grant);
        await previewIdentityExchangeGate.pass();
        const result = previewIdentityExchange?.(selection) || {
          identity: selection.mode === "guest" ? null : {
            email: selection.selector?.type === "email" ? selection.selector.value : "",
            login: selection.selector?.type === "login" ? selection.selector.value : "",
            selector: selection.selector,
            userId: "app-user",
            username: selection.displayName || selection.selector?.value
          },
          ok: true
        };
        await fulfillJson(route, result, {
          status: result.status || (result.ok === false ? 400 : 200)
        });
        return;
      }
      previewLoadCount += 1;
      await previewResponseGate.pass();
      await route.fulfill({
        body: previewAppHtml({
          lateModule: holdPreviewModule || previewModuleFailureCount > 0,
          targetOrigin: new URL(TARGET_APP_URL).origin
        }),
        contentType: "text/html"
      });
    });
  }
  const conversation = realChat ? await realConversation(page, session) : null;
  if (conversation) conversation.state.conversationLog = conversationLog as Array<Record<string, unknown>>;
  return {
    conversation,
    async close() {
      await previewServer?.close();
    },
    getLaunchStartPayloads() {
      return launchStartPayloads;
    },
    async publishLaunchReady() {
      initialLaunchStatusActive = false;
      launchStarted = true;
      // Deliver to the real listeners; onevent would buffer indefinitely because
      // this HTTP fixture does not establish a live Socket.IO connection.
      await page.evaluate((sessionId) => {
        const app = (document.querySelector("#app") as unknown as {
          __vue_app__: { _context: { provides: Record<string, {
            emitEvent(args: unknown[]): void;
          }> } };
        }).__vue_app__;
        app._context.provides["jskit.realtime.runtime.client.socket"].emitEvent(
          ["vibe64.session.changed", {
            sessionId,
            reason: "output-target-ready",
            clientRefresh: { includeOutputs: true }
          }]
        );
      }, session.sessionId);
    },
    getSessionCreationRequestCount() {
      return sessionCreationRequestCount;
    },
    setSharedDevelopmentDatabase(value: boolean) {
      sharedDevelopmentDatabaseActive = value;
    },
    releaseNextSessionCreation() {
      sessionCreationReleases.shift()?.();
    },
    getAttachmentUploads() {
      return [...attachmentUploads];
    },
    releaseAttachmentUpload() {
      const held = heldAttachmentUploads.shift();
      if (held) held();
      else releasedAttachmentUploads += 1;
    },
    openLaunchStarts: launchStartGate.open,
    openPreviewIdentityExchanges: previewIdentityExchangeGate.open,
    openPreviewResponses: previewResponseGate.open,
    closePreviewResponses: previewResponseGate.close,
    openSessionList: sessionListGate.open,
    getAttachmentDeletes() {
      return [...attachmentDeletes];
    },
    getAgentTerminalControlPayloads() {
      return [...agentTerminalControlPayloads];
    },
    getLaunchStatusRequestCount() {
      return launchStatusReadCount;
    },
    getSavedText(path: string) {
      return sourceEditor?.getText(path) || "";
    },
    setText(path: string, text: string) {
      sourceEditor?.setText(path, text);
    },
    getTreeRequests() {
      return sourceEditor?.getTreeRequests() || [];
    },
    getPreviewLoadCount() {
      return previewServer?.getLoadCount() || previewLoadCount;
    },
    getPreviewModuleCompleted() {
      return previewModuleCompleted;
    },
    openPreviewModule() {
      previewModuleGate.open();
    },
    getPreviewModuleRequestCount() {
      return previewModuleRequestCount;
    },
    getPreviewIdentitySelections() {
      return [...previewIdentitySelections];
    }
  };
}

function previewIdentityCapability() {
  return {
    available: true,
    defaultIdentityName: "admin",
    defaultMode: "identity",
    disabledReason: "",
    identities: [
      {
        name: "admin",
        type: "email",
        value: "ada@example.com"
      },
      {
        name: "worker",
        type: "login",
        value: "kim"
      },
      {
        name: "missing",
        type: "email",
        value: "missing@example.com"
      }
    ],
    identityTypes: ["email", "login", "user-id"],
    rejectedIdentities: []
  };
}

function normalizePreviewIdentitySelection(
  value: unknown,
  capability: Record<string, unknown> | null
): PreviewIdentitySelection {
  const selection = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const mode = String(selection.mode || "identity");
  if (mode === "identity") {
    const identities = Array.isArray(capability?.identities)
      ? capability.identities as Record<string, unknown>[]
      : [];
    const requestedName = String(selection.identityName || "").trim().toLowerCase();
    const identity = requestedName && requestedName !== "default"
      ? identities.find((entry) => String(entry.name || "") === requestedName)
      : identities[0];
    const selector = normalizePreviewIdentitySelector(identity);
    return identity && selector
      ? {
          displayName: String(identity.name || ""),
          mode,
          name: String(identity.name || ""),
          selector
        }
      : { mode };
  }
  return { mode: "guest" };
}

function normalizePreviewIdentitySelector(value: unknown): PreviewIdentitySelector | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const source = value as Record<string, unknown>;
  const type = String(source.type || "") as PreviewIdentitySelector["type"];
  const rawValue = String(source.value || "").trim();
  if (!["email", "login", "user-id"].includes(type) || !rawValue) {
    return null;
  }
  return {
    type,
    value: type === "email" ? rawValue.toLowerCase() : rawValue
  };
}

function escapeRegExp(value: string) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function createSourceEditorMock(initialFiles: Record<string, string>) {
  const files = new Map(Object.entries(initialFiles));
  const policy = sourceEditorFilePolicy();
  const treeRequests: Array<{
    limit: number;
    offset: number;
    path: string;
  }> = [];
  let version = 1;

  function fileHash(path: string) {
    return `${path}:${version}`;
  }

  function sortedFilePaths() {
    return Array.from(files.keys())
      .filter((filePath) => !sourceEditorPathExcluded(policy, filePath))
      .sort((left, right) => left.localeCompare(right));
  }

  function readTree(input: {
    limit?: number;
    offset?: number;
    path?: string;
  } = {}) {
    const request = {
      limit: Number(input.limit || 20),
      offset: Number(input.offset || 0),
      path: String(input.path || "")
    };
    treeRequests.push(request);
    const root = sourceEditorTreeFromPaths(sortedFilePaths());
    const directory = findSourceEditorTreeDirectory(root, request.path);
    return {
      ok: true,
      policy,
      root: "",
      tree: sourceEditorDirectoryPage(directory || {
        children: [],
        name: request.path.split("/").filter(Boolean).at(-1) || "",
        path: request.path,
        type: "directory"
      }, request)
    };
  }

  function listFiles(query: string) {
    const normalizedQuery = String(query || "").trim().toLowerCase();
    return {
      files: sortedFilePaths()
        .filter((filePath) => !normalizedQuery || filePath.toLowerCase().includes(normalizedQuery))
        .map((filePath) => ({
          language: filePath.endsWith(".js") ? "javascript" : "text",
          name: filePath.split("/").at(-1) || filePath,
          path: filePath
        })),
      ok: true,
      query,
      truncated: false
    };
  }

  function search(query: string) {
    const needle = String(query || "");
    const results: Array<Record<string, unknown>> = [];
    if (needle) {
      for (const filePath of sortedFilePaths()) {
        const lines = String(files.get(filePath) || "").split(/\r?\n/u);
        lines.forEach((line, index) => {
          const column = line.indexOf(needle);
          if (column >= 0) {
            results.push({
              column: column + 1,
              line: index + 1,
              path: filePath,
              preview: line
            });
          }
        });
      }
    }
    return {
      ok: true,
      query,
      results,
      truncated: false
    };
  }

  function readFile(filePath: string) {
    const path = String(filePath || "");
    return {
      file: {
        hash: fileHash(path),
        language: "javascript",
        path,
        text: files.get(path) || ""
      },
      ok: true,
      revealTree: sourceEditorTreeFromPaths([path])
    };
  }

  function saveFile(payload: unknown) {
    const record = payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload as { path?: string; text?: string }
      : {};
    const path = String(record.path || "");
    files.set(path, String(record.text ?? ""));
    version += 1;
    return readFile(path);
  }

  function resolvePath(payload: unknown) {
    const record = payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload as { fromPath?: string; target?: string }
      : {};
    const fromPath = String(record.fromPath || "").replaceAll("\\", "/");
    const target = String(record.target || "").replaceAll("\\", "/").split(/[?#]/u)[0];
    const fromDirectory = fromPath.split("/").slice(0, -1).join("/");
    const basePath = target.startsWith("/")
      ? target.slice(1)
      : normalizeSourceEditorMockPath(`${fromDirectory}/${target}`);
    for (const candidatePath of sourceEditorResolveMockCandidates(basePath)) {
      if (files.has(candidatePath) && !sourceEditorPathExcluded(policy, candidatePath)) {
        return {
          file: {
            language: candidatePath.endsWith(".js") ? "javascript" : "text",
            path: candidatePath
          },
          ok: true,
          path: candidatePath,
          resolved: true,
          target
        };
      }
    }
    return {
      ok: true,
      resolved: false,
      target
    };
  }

  // The session's Files locate, as the server answers it (tests/server/fileAreaLinks.unit.test.js):
  // a path in the session's source is in Repo; anything else here is outside Files.
  function locate(value: string) {
    const linkPath = String(value || "").replaceAll("\\", "/");
    const filePath = normalizeSourceEditorMockPath(linkPath);
    if (!filePath || /^[/$]/u.test(linkPath) || linkPath.split("/").includes("..")) {
      return {
        body: { code: "vibe64_files_link_outside", error: "That is not in this session's or this project's Files.", ok: false },
        status: 404
      };
    }
    const type = files.has(filePath)
      ? "file"
      : sortedFilePaths().some((candidate) => candidate.startsWith(`${filePath}/`)) ? "directory" : "missing";
    return { body: { area: "repo", ok: true, path: filePath, type }, status: 200 };
  }

  return {
    getText(path: string) {
      return files.get(path) || "";
    },
    getTreeRequests() {
      return [...treeRequests];
    },
    listFiles,
    locate,
    readFile,
    readTree,
    resolvePath,
    saveFile,
    search,
    setText(path: string, text: string) {
      files.set(path, text);
      version += 1;
    }
  };
}

function normalizeSourceEditorMockPath(value: string) {
  const parts: string[] = [];
  for (const part of String(value || "").split("/")) {
    if (!part || part === ".") {
      continue;
    }
    if (part === "..") {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return parts.join("/");
}

function sourceEditorResolveMockCandidates(pathValue: string) {
  const normalizedPath = normalizeSourceEditorMockPath(pathValue);
  const hasExtension = /\.[^/.]+$/u.test(normalizedPath);
  const extensions = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".vue", ".json", ".css"];
  return [
    normalizedPath,
    ...(hasExtension ? [] : extensions.map((suffix) => `${normalizedPath}${suffix}`)),
    ...extensions.map((suffix) => `${normalizedPath}/index${suffix}`)
  ];
}

function sourceEditorTreeFromPaths(paths: string[]) {
  const root = {
    children: [] as Array<Record<string, unknown>>,
    loaded: false,
    name: "",
    path: "",
    type: "directory"
  };

  for (const filePath of paths) {
    let directory = root;
    const parts = filePath.split("/").filter(Boolean);
    for (let index = 0; index < parts.length; index += 1) {
      const name = parts[index];
      const childPath = parts.slice(0, index + 1).join("/");
      if (index === parts.length - 1) {
        directory.children.push({
          language: name.endsWith(".js") ? "javascript" : "text",
          name,
          path: childPath,
          size: 0,
          type: "file"
        });
        continue;
      }
      let child = directory.children.find((candidate) => (
        candidate.type === "directory" && candidate.path === childPath
      )) as typeof root | undefined;
      if (!child) {
        child = {
          children: [],
          loaded: false,
          name,
          path: childPath,
          type: "directory"
        };
        directory.children.push(child);
      }
      directory = child;
    }
  }

  sortSourceEditorTree(root);
  return root;
}

function sortSourceEditorTree(node: Record<string, unknown>) {
  const children = Array.isArray(node.children)
    ? node.children as Array<Record<string, unknown>>
    : [];
  children.sort((left, right) => {
    if (left.type !== right.type) {
      return left.type === "directory" ? -1 : 1;
    }
    return String(left.name || "").localeCompare(String(right.name || ""));
  });
  for (const child of children) {
    if (child.type === "directory") {
      sortSourceEditorTree(child);
    }
  }
}

function findSourceEditorTreeDirectory(node: Record<string, unknown>, directoryPath = ""): Record<string, unknown> | null {
  if (node.type !== "directory") {
    return null;
  }
  if (String(node.path || "") === String(directoryPath || "")) {
    return node;
  }
  for (const child of Array.isArray(node.children) ? node.children as Array<Record<string, unknown>> : []) {
    const found = findSourceEditorTreeDirectory(child, directoryPath);
    if (found) {
      return found;
    }
  }
  return null;
}

function sourceEditorDirectoryPage(node: Record<string, unknown>, {
  limit = 20,
  offset = 0
}: {
  limit?: number;
  offset?: number;
} = {}) {
  const children = Array.isArray(node.children)
    ? node.children as Array<Record<string, unknown>>
    : [];
  const normalizedLimit = Math.max(1, Number(limit || 20));
  const normalizedOffset = Math.max(0, Number(offset || 0));
  const pageChildren = children
    .slice(normalizedOffset, normalizedOffset + normalizedLimit)
    .map((child) => child.type === "directory"
      ? {
          children: [],
          hasMore: false,
          limit: normalizedLimit,
          loaded: false,
          name: child.name,
          nextOffset: 0,
          offset: 0,
          path: child.path,
          total: 0,
          truncated: false,
          type: "directory"
        }
      : child);
  const nextOffset = Math.min(children.length, normalizedOffset + pageChildren.length);
  return {
    children: pageChildren,
    hasMore: nextOffset < children.length,
    limit: normalizedLimit,
    loaded: true,
    name: node.name,
    nextOffset,
    offset: normalizedOffset,
    path: node.path,
    total: children.length,
    truncated: false,
    type: "directory"
  };
}

// The bridge answers only the editors that asked for the Preview, as the proxy
// injects it; here that is the editor page the test opens.
function previewAppHtml({
  lateModule = false,
  targetOrigin = new URL(TARGET_APP_URL).origin
}: {
  lateModule?: boolean;
  targetOrigin?: string;
} = {}) {
  const moduleScript = lateModule
    ? "<script type=\"module\" src=\"/vibe64-test-late-module.js\"></script>"
    : "";
  return injectLaunchPreviewBridge(
    `<!doctype html><html><head><title>Preview</title>${moduleScript}</head><body><div id="app">Preview app</div></body></html>`,
    {
      parentOrigins: [new URL(BASE_URL).origin],
      targetOrigin
    }
  );
}

/**
 * The real proxy in front of a real target that stays down until `bringUp()`. The proxy connects to that target and
 * presents the address the mocked status names. The target holds its port from the start, so no other test or process
 * can take it in between: until `bringUp()` it closes each connection unanswered, which the proxy reads as an app
 * that is away (ECONNRESET), as it reads a refused one.
 */
async function proxiedTargetThatIsDown(html: (url: string) => string) {
  let up = false;
  const target = createHttpServer((request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(html(String(request.url)));
  });
  target.on("connection", (socket) => {
    if (!up) socket.destroy();
  });
  await listenOnLoopback(target);
  const { port } = target.address() as AddressInfo;
  // An explicit environment: the runner's shell must not change what the proxy does.
  const registry = createLaunchPreviewProxyRegistry({ env: { APP_ENV: "test" } });
  let proxy: Awaited<ReturnType<typeof registry.ensure>>;
  try {
    proxy = await registry.ensure({
      editorOrigin: BASE_URL,
      sessionId: SESSION_ID,
      targetHref: TARGET_APP_URL
    }, `http://127.0.0.1:${port}/home`);
  } catch (error) {
    // The caller's try is not entered yet: nothing else closes the target that already holds its port.
    await registry.closeAll();
    target.closeAllConnections();
    await closeHttpServer(target);
    throw error;
  }
  return {
    previewHref: proxy.href,
    proxyOrigin: new URL(proxy.href).origin,
    bringUp() {
      up = true;
    },
    async close() {
      await registry.closeAll();
      target.closeAllConnections();
      await closeHttpServer(target);
    }
  };
}

async function startPreviewAppServer({
  bootstrapToken = "",
  targetOrigin = new URL(TARGET_APP_URL).origin
}: {
  bootstrapToken?: string;
  targetOrigin?: string;
} = {}) {
  let loadCount = 0;
  const server = createHttpServer((request, response) => {
    loadCount += 1;
    const address = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${address.port}`;
    const url = new URL(String(request.url || "/"), origin);
    if (bootstrapToken && url.searchParams.get("vibe64_preview_token") === bootstrapToken) {
      url.searchParams.delete("vibe64_preview_token");
      response.writeHead(302, {
        Location: url.toString(),
        "Set-Cookie": `vibe64_preview_token_${address.port}=${bootstrapToken}; Path=/; HttpOnly`
      });
      response.end();
      return;
    }
    response.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8"
    });
    response.end(previewAppHtml({
      targetOrigin
    }));
  });
  await listenOnLoopback(server);
  const address = server.address() as AddressInfo;
  return {
    async close() {
      await closeHttpServer(server);
    },
    href: `http://127.0.0.1:${address.port}/home`,
    getLoadCount() {
      return loadCount;
    }
  };
}

function listenOnLoopback(server: HttpServer) {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function closeHttpServer(server: HttpServer) {
  if (!server.listening) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

// An error or exit the mocked stream holds until the test calls releaseTerminalEvent(page), so the test reads the
// terminal before it arrives and again after.
type HeldTerminalEvent = { error: string } | { exitCode: number };

async function mockLaunchTerminalSocket(page: Page, {
  heldTerminalEvent = null,
  terminalSocketNeverSettles = false
}: {
  heldTerminalEvent?: HeldTerminalEvent | null;
  terminalSocketNeverSettles?: boolean;
} = {}) {
  await page.addInitScript(({
    heldTerminalEvent: heldEvent,
    targetAppUrl,
    terminalSocketNeverSettles: neverSettles
  }) => {
    const OriginalWebSocket = window.WebSocket;
    (window as typeof window & { __vibe64LaunchTerminalMessages?: string[] })
      .__vibe64LaunchTerminalMessages = [];
    (window as typeof window & { __vibe64AgentTerminalMessages?: string[] })
      .__vibe64AgentTerminalMessages = [];
    // A stream that opens after the release sends the held event at once.
    let heldEventReleased = false;
    const heldEventSends: Array<() => void> = [];
    (window as typeof window & { __vibe64ReleaseTerminalEvent?: () => void })
      .__vibe64ReleaseTerminalEvent = () => {
        heldEventReleased = true;
        for (const send of heldEventSends.splice(0)) send();
      };

    class MockWebSocket extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = MockWebSocket.CONNECTING;
      url = "";

      constructor(url: string | URL) {
        super();
        this.url = String(url || "");
        const pathname = new URL(this.url, window.location.href).pathname;
        const agentTerminal = pathname.includes("/agent-terminal/");
        const launchTerminal = pathname.includes("/output-runs/");
        if (!agentTerminal && !launchTerminal) {
          return new OriginalWebSocket(url);
        }
        if (neverSettles) {
          return;
        }
        window.setTimeout(() => {
          this.readyState = MockWebSocket.OPEN;
          this.dispatchEvent(new Event("open"));
          this.dispatchEvent(new MessageEvent("message", {
            data: JSON.stringify({
              session: {
                commandPreview: agentTerminal ? "codex" : "npm run dev",
                id: agentTerminal ? "server-agent-terminal" : "server-launch-terminal",
                metadata: agentTerminal ? {} : {
                  actions: [
                    {
                      href: targetAppUrl,
                      id: "url-dev",
                      kind: "url",
                      label: "Open browser"
                    }
                  ],
                  launchReady: true,
                  outputTargetId: "dev",
                  outputTargetLabel: "Run app"
                },
                ok: true,
                output: agentTerminal ? "Codex ready" : `action:url:${targetAppUrl}\nready`,
                status: "running"
              },
              type: "snapshot"
            })
          }));
          if (heldEvent) {
            const send = () => {
              this.dispatchEvent(new MessageEvent("message", {
                data: JSON.stringify("error" in heldEvent
                  ? { error: heldEvent.error, type: "error" }
                  : { exitCode: heldEvent.exitCode, status: "exited", type: "status" })
              }));
            };
            if (heldEventReleased) send();
            else heldEventSends.push(send);
          }
        }, 0);
      }

      send(data: string | ArrayBufferLike | Blob | ArrayBufferView) {
        const pathname = new URL(this.url, window.location.href).pathname;
        if (pathname.includes("/agent-terminal/")) {
          (window as typeof window & { __vibe64AgentTerminalMessages?: string[] })
            .__vibe64AgentTerminalMessages?.push(String(data));
          return;
        }
        (window as typeof window & { __vibe64LaunchTerminalMessages?: string[] })
          .__vibe64LaunchTerminalMessages?.push(String(data));
      }

      close() {
        this.readyState = MockWebSocket.CLOSED;
        this.dispatchEvent(new CloseEvent("close"));
      }
    }

    window.WebSocket = MockWebSocket as unknown as typeof WebSocket;
  }, {
    heldTerminalEvent,
    targetAppUrl: TARGET_APP_URL,
    terminalSocketNeverSettles
  });
}

async function releaseTerminalEvent(page: Page) {
  await page.evaluate(() => {
    (window as typeof window & { __vibe64ReleaseTerminalEvent: () => void }).__vibe64ReleaseTerminalEvent();
  });
}

function launchStatusPayload(options: {
  activeTerminal?: unknown;
  previewHref?: string;
  previewIdentity?: Record<string, unknown> | null;
} = {}) {
  const previewHref = options.previewHref || PROXY_APP_URL;
  const terminal = Object.hasOwn(options, "activeTerminal")
    ? options.activeTerminal
    : {
        commandPreview: "npm run dev",
        id: "server-launch-terminal",
        metadata: {
          actions: [
            {
              href: TARGET_APP_URL,
              id: "url-dev",
              kind: "url",
              label: "Open browser"
            }
          ],
          launchReady: true,
          outputTargetId: "dev",
          outputTargetLabel: "Run app"
        },
        output: `action:url:${TARGET_APP_URL}\nready`,
        running: true,
        status: "running"
      };
  const devOutputTarget = {
    available: true,
    default: true,
    downloads: [],
    id: "dev",
    label: "Run app",
    mode: "interactive",
    presentation: {
      kind: "web"
    }
  };
  return {
    activeTerminal: terminal,
    outputRuns: [],
    outputTargets: [
      devOutputTarget
    ],
    ok: true,
    ...(options.previewIdentity ? { previewIdentity: options.previewIdentity } : {}),
    openTarget: {
      available: true,
      href: TARGET_APP_URL,
      kind: "url",
      label: "Open browser",
      previewHref
    },
    previewTarget: {
      available: true,
      disabledReason: "",
      href: previewHref,
      kind: "url",
      label: "Preview",
      targetHref: TARGET_APP_URL
    }
  };
}

function idleLaunchStatusPayload(outputTargets: unknown[] = []) {
  return {
    activeTerminal: null,
    outputRuns: [],
    outputTargets,
    ok: true,
    preview: {
      state: "idle",
      canStart: outputTargets.some((target) => (target as { available?: boolean }).available !== false),
      canRestart: false,
      canShowLog: false
    },
    openTarget: {
      available: false,
      disabledReason: "Run an output target first.",
      href: "",
      kind: "url",
      label: "Open browser",
      previewHref: ""
    },
    previewTarget: {
      available: false,
      disabledReason: "Run an output target first.",
      href: "",
      kind: "url",
      label: "Preview",
      targetHref: ""
    }
  };
}

function previewAvailabilitySequence() {
  const previewTarget = {
    default: true,
    downloads: [],
    id: "dev",
    label: "Run app",
    mode: "interactive",
    presentation: { kind: "web" }
  };
  return [
    idleLaunchStatusPayload([
      {
        ...previewTarget,
        available: false,
        disabledReason: "Install dependencies before running the app."
      }
    ]),
    idleLaunchStatusPayload([
      {
        ...previewTarget,
        available: true
      }
    ])
  ];
}

function sessionPayload({
  agentTerminal = null,
  includeWorktreePaths = true,
  sessionId = SESSION_ID,
  sessionName = "Renderer session"
}: {
  agentTerminal?: Record<string, unknown> | null;
  includeWorktreePaths?: boolean;
  sessionId?: string;
  sessionName?: string;
} = {}) {
  const sourcePath = `/workspace/managed-sources/test/projects/example/sessions/active/${sessionId}/source`;
  const createdAt = "2026-05-24T00:00:00.000Z";
  const sessionRoot = sessionRuntimeRoot(sessionId);
  const session = {
    agentRuns: [],
    agentSession: {
      identity: null,
      providerId: "codex",
      terminal: agentTerminal,
      thread: {
        id: `thread-${sessionId}`
      },
      transportId: "codex_app_server",
      turn: {
        active: false
      },
      workdir: sourcePath
    },
    assistantSelection: {
      agentId: "codex",
      catalogRevision: TEST_ASSISTANT_CATALOG_REVISION,
      engineId: "codex",
      modelId: "gpt-5.6-sol",
      modelProviderId: "openai",
      variantId: "xhigh"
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
      sessionId,
      updatedAt: createdAt
    },
    metadata: includeWorktreePaths
      ? {
          source_kind: "session_clone",
          source_path: sourcePath,
          source_path_authority: "managed_session_source"
        }
      : {},
    revision: 1,
    sessionId,
    sessionName,
    sessionRoot,
    stateRoot: `${sessionRoot}/state`,
    status: "active",
    targetRoot: "/workspace/example-target-app",
    updatedAt: createdAt
  };
  if (!includeWorktreePaths) {
    return session;
  }
  return {
    ...session,
    sourcePath,
    sourceReady: true
  };
}

function sourceEditorExplanationPayload(payload: SourceExplanationPayload = {}, text = "") {
  const path = String(payload.path || "src/App.js");
  const startLine = Math.max(1, Number(payload.startLine || 1));
  const endLine = Math.max(startLine, Number(payload.endLine || startLine));
  return {
    agentThreadId: "agent-thread-source-explanation",
    agentTurnId: "agent-turn-source-explanation",
    body: text,
    createdAt: "2026-05-24T00:00:00.000Z",
    engine: "agent-chat",
    followups: [],
    id: String(payload.explanationId || "exp_source_explanation"),
    messages: [
      {
        createdAt: "2026-05-24T00:00:00.000Z",
        id: String(payload.userMessageId || "msg_user"),
        role: "user",
        status: "complete",
        text: `Explain the whole file ${path}.`
      },
      {
        createdAt: "2026-05-24T00:00:01.000Z",
        id: String(payload.assistantMessageId || "msg_assistant"),
        role: "assistant",
        status: "complete",
        text
      }
    ],
    model: "agent-chat",
    sourceRange: {
      endColumn: Math.max(1, Number(payload.endColumn || 1)),
      endLine,
      language: "vue",
      path,
      scope: String(payload.scope || "file"),
      startColumn: Math.max(1, Number(payload.startColumn || 1)),
      startLine
    },
    status: "ready",
    summary: text.split(/\n\n/u)[0] || text,
    title: `${path.split("/").at(-1) || "Code"} full file`
  };
}

async function fulfillJson(route: Route, payload: unknown, {
  status = 200
}: {
  status?: number;
} = {}) {
  await route.fulfill({
    body: JSON.stringify(payload),
    contentType: "application/json",
    status
  });
}

async function fulfillNdjson(route: Route, events: unknown[]) {
  await route.fulfill({
    body: `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
    contentType: "application/x-ndjson"
  });
}

// Runs at 390px. Before each control the behaviour uses (and with each dialog open) the chat is checked at 1440px in
// place, the screenshots are taken there too, and the page then opens afresh at 1440px with the sent attachments.
for (const engine of ["codex", "opencode"]) {
  test(`@shared-attachments ${engine} references, removal, sent previews and downloads`, async ({ page }, testInfo) => {
    const [width, wide] = widthsOf([390, 950], [1440, 950]);
    await page.setViewportSize(width);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await mockLaunchTerminalSocket(page);
    const base = sessionPayload();
    const session = engine === "codex" ? base : {
      ...base,
      agentSession: { ...base.agentSession, providerId: "opencode", transportId: "opencode_server" },
      assistantSelection: { agentId: "build", catalogRevision: TEST_ASSISTANT_CATALOG_REVISION, engineId: "opencode", modelId: "glm-5.3", modelProviderId: "zai-coding-plan", variantId: "high" }
    };
    const conversationLog: unknown[] = [];
    const { conversation } = await mockLaunchSession(page, { session, conversationLog, realChat: true, assistantCatalog: assistantCatalogPayload({ includeOpenCode: true }) });
    const uploads = new Map<string, AttachmentUpload>();
    const deleted: string[] = [];
    // Attachment requests outside the session's own attachment path; asserted from the test body, not inside the route.
    const foreignAttachmentPaths: string[] = [];
    const messages = conversation!.state.messages;
    let imageUnavailable = false;
    // Chromium's same-origin `download` requests bypass page routing. Serve
    // actual file responses so this verifies saved bytes as well as the UI.
    const downloadServer = createHttpServer((request, response) => {
      const url = new URL(request.url || "/", BASE_URL);
      if (url.pathname.startsWith(`${SCOPED_API_PREFIX}/vibe64/sessions/${SESSION_ID}/agent-attachments/`)) {
        const uploaded = uploads.get(url.pathname.split("/").at(-1) || "");
        if (!uploaded || (imageUnavailable && url.searchParams.has("inline"))) { response.writeHead(404).end(); return; }
        response.writeHead(200, {
          "content-type": uploaded.contentType,
          "content-disposition": url.searchParams.has("inline") ? "inline" : `attachment; filename="${uploaded.fileName}"`,
          "cache-control": "no-store"
        }).end(uploaded.bytes);
        return;
      }
      const upstream = requestHttp(url, { method: request.method, headers: { ...request.headers, host: new URL(BASE_URL).host } }, (incoming) => {
        response.writeHead(incoming.statusCode || 502, incoming.headers);
        incoming.pipe(response);
      });
      upstream.on("error", () => response.writeHead(502).end());
      request.pipe(upstream);
    });
    await listenOnLoopback(downloadServer);
    try {
    await page.route(/\/agent-attachments(?:\/[^/?]+)?(?:\?.*)?$/u, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (!url.pathname.startsWith(`${SCOPED_API_PREFIX}/vibe64/sessions/${SESSION_ID}/agent-attachments`)) foreignAttachmentPaths.push(url.pathname);
      if (request.method() === "POST") {
        const uploaded = await readMultipartAttachment(request);
        const id = `aaaaaaaa-aaaa-4aaa-8aaa-${String(uploads.size + 1).padStart(12, "0")}`;
        uploads.set(id, uploaded);
        await fulfillJson(route, { ok: true, attachmentId: id, fileName: uploaded.fileName, size: uploaded.bytes.length, path: `/private/upload/${id}`, contentType: uploaded.contentType });
      } else if (request.method() === "DELETE") {
        deleted.push(url.pathname.split("/").at(-1) || "");
        await fulfillJson(route, { ok: true });
      } else {
        await route.continue();
      }
    });
    conversation!.state.deliver = (payload) => {
      conversationLog.push({
        turnId: "attachment-turn",
        user: { role: "user", at: new Date().toISOString(), messageId: payload.messageId, text: payload.displayMessage || payload.message, attachments: payload.displayAttachments }
      });
      return { ok: true, delivered: true, messageId: payload.messageId };
    };
    await page.goto(`http://127.0.0.1:${(downloadServer.address() as AddressInfo).port}${DEVELOPMENT_PATH}`);
    const composer = page.getByLabel("Message AI assistant");
    await composer.fill("Inspect these");
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aFe0AAAAASUVORK5CYII=", "base64");
    const atWide = (check: () => Promise<unknown>) => atOtherWidths(page, [wide], async (other) => {
      await check();
      await expectUsableIn(page, SESSION_AREA, other.name);
    });
    const chooser = page.waitForEvent("filechooser");
    await atWide(() => page.getByRole("button", { name: "Add to message", exact: true }).click({ trial: true }));
    await page.getByRole("button", { name: "Add to message", exact: true }).click();
    await atWide(() => page.getByRole("button", { name: "Attach files", exact: true }).click({ trial: true }));
    await page.getByRole("button", { name: "Attach files", exact: true }).click();
    await (await chooser).setFiles([
      { name: "one.png", mimeType: "image/png", buffer: png },
      { name: "two.png", mimeType: "image/png", buffer: png },
      { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Saved attachment") }
    ]);
    await expect(page.locator(".assistant-attachment-queue__item--ready")).toHaveCount(3);
    for (const reference of ["[Image #1]", "[Image #2]", "[File #1]"]) {
      expect(await composer.inputValue()).toContain(reference);
    }
    await expect(composer).not.toHaveValue(/\/private\/upload/u);
    await page.screenshot({ path: testInfo.outputPath("attachment-composer.png"), animations: "disabled" });
    await atWide(async () => {
      await page.screenshot({ path: testInfo.outputPath(`attachment-composer-${wide.name}.png`), animations: "disabled" });
      await page.getByRole("button", { name: /\[Image #[12]\] one.png/u }).click({ trial: true });
      await page.getByRole("button", { name: "Remove one.png", exact: true }).click({ trial: true });
      await page.getByRole("button", { name: "Send message", exact: true }).click({ trial: true });
    });
    await page.getByRole("button", { name: /\[Image #[12]\] one.png/u }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect.poll(() => dialog.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
    await atWide(async () => {
      await expect(dialog.locator("img")).toBeVisible();
      await dialog.getByRole("button", { name: "Close", exact: true }).click({ trial: true });
    });
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await page.getByRole("button", { name: "Remove one.png", exact: true }).click();
    await expect(composer).toHaveValue(/^Inspect these\s+\[Image #1\]\s+\[File #1\]\s*$/u);
    await expect.poll(() => deleted.length).toBe(1);
    await composer.fill("I removed the tokens myself.");
    await expect(page.locator(".assistant-attachment-queue__item--ready")).toHaveCount(2);
    expect(deleted).toHaveLength(1);
    await composer.fill("Review [Image #1] and [File #1]. I edited this.");
    await page.getByRole("button", { name: "Send message", exact: true }).click();
    await expect.poll(() => messages.length).toBe(1);
    expect(messages[0].message).toBe("Review [Image #1] and [File #1]. I edited this.");
    expect(messages[0].attachmentIds).toHaveLength(2);
    expect(JSON.stringify(messages[0])).not.toContain("/private/upload");
    await expect(page.locator(".assistant-attachment-queue__item--ready")).toHaveCount(0);
    expect(uploads.size).toBe(3);
    expect(deleted).toHaveLength(1);
    const sent = page.locator(".assistant-conversation-attachments");
    await atWide(async () => {
      await sent.getByRole("button", { name: /two.png/u }).click({ trial: true });
      await sent.getByRole("button", { name: /notes.txt/u }).click({ trial: true });
    });
    await sent.getByRole("button", { name: /two.png/u }).click();
    await expect.poll(() => dialog.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    imageUnavailable = true;
    await sent.getByRole("button", { name: /two.png/u }).click();
    await expect(dialog.getByText("Preview is unavailable for this file.", { exact: false })).toBeVisible();
    await expect(dialog.getByRole("link", { name: "Download", exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    imageUnavailable = false;
    await sent.getByRole("button", { name: /notes.txt/u }).click();
    await expect(dialog.getByText("Preview is unavailable for this file.", { exact: false })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath("attachment-dialog.png"), animations: "disabled" });
    await atWide(async () => {
      await expect(dialog.getByText("Preview is unavailable for this file.", { exact: false })).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`attachment-dialog-${wide.name}.png`), animations: "disabled" });
      await dialog.getByRole("link", { name: "Download", exact: true }).click({ trial: true });
      await dialog.getByRole("button", { name: "Close", exact: true }).click({ trial: true });
    });
    const download = page.waitForEvent("download");
    await dialog.getByRole("link", { name: "Download", exact: true }).click();
    const downloaded = await download;
    expect(downloaded.suggestedFilename()).toBe("notes.txt");
    expect(await readFile((await downloaded.path())!, "utf8")).toBe("Saved attachment");
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await page.reload();
    await expect(sent.getByRole("button", { name: /\[Image #1\] two.png/u })).toBeVisible();
    await sent.getByRole("button", { name: /two.png/u }).click();
    await expect.poll(() => dialog.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await composer.fill("Pasted screenshot");
    await composer.evaluate((textarea, bytes) => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([new Uint8Array(bytes)], "pasted.png", { type: "image/png" }));
      textarea.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
    }, [...png]);
    await expect(composer).toHaveValue(/Pasted screenshot\s+\[Image #1\]/u);
    await expect(page.getByRole("button", { name: /\[Image #1\] pasted.png/u })).toBeVisible();
    await atWide(() => page.getByRole("button", { name: "Remove pasted.png", exact: true }).click({ trial: true }));
    await page.getByRole("button", { name: "Remove pasted.png", exact: true }).click();
    await expect(composer).toHaveValue(/^Pasted screenshot\s*$/u);
    // The page opens afresh at 1440px, the sent attachments shown and their preview at hand.
    await page.setViewportSize(wide);
    await page.reload();
    await expect(sent.getByRole("button", { name: /\[Image #1\] two.png/u })).toBeVisible();
    await sent.getByRole("button", { name: /two.png/u }).click({ trial: true });
    await page.getByRole("button", { name: "Add to message", exact: true }).click({ trial: true });
    await expectUsableIn(page, SESSION_AREA, wide.name);
    expect(errors).toEqual([]);
    expect(foreignAttachmentPaths).toEqual([]);
    } finally {
      downloadServer.closeAllConnections();
      await closeHttpServer(downloadServer);
    }
  });
}

// Below 960px the file browser folds away and the file fills the editor; 1280px keeps the browser shown throughout,
// so it keeps its own run and 768px merges into 390px. At 768px each screen the behaviour acts on is checked in place
// (the browser folded, the file filling the editor, Download as an icon, the controls usable), and Files then opens
// afresh at 768px with its browser folded.
for (const { width, otherWidths } of [
  { width: 390, otherWidths: widthsOf([768, 844]) },
  { width: 1280, otherWidths: [] as Width[] }
]) {
  test(`@mobile-files file content keeps the workspace at ${[width, ...otherWidths.map((other) => other.width)].join("px and ")}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 844 });
    await mockLaunchTerminalSocket(page);
    await mockLaunchSession(page, {
      sourceEditorFiles: {
        "app.js": "export const ready = true;\n".repeat(60),
        "another-file-with-a-long-name.js": "export const another = true;\n"
      }
    });
    await page.route("**/sessions/*/files", (route) => fulfillJson(route, {
      ok: true, areas: ["repo", "drop-zone", "session"]
    }));
    await page.route(/\/files\/(?:session|drop-zone)\/(?:tree|file)\?/u, (route) => {
      const isTree = new URL(route.request().url()).pathname.endsWith("/tree");
      return fulfillJson(route, isTree
        ? { ok: true, tree: { children: [{ type: "file", path: "notes.txt", name: "notes.txt", size: 20 }] } }
        : { ok: true, file: { path: "notes.txt", text: "Preview the whole file.\n", hash: "test-hash" } });
    });
    await page.goto(`${BASE_URL}${DASHBOARD_PATH}/files`);
    const editor = page.getByLabel("Session source editor", { exact: true });
    const browser = editor.locator(".vibe64-source-editor__sidebar");
    const content = editor.locator(".vibe64-source-editor__codemirror");
    const editorRoot = '[aria-label="Session source editor"]';
    const atOthers = (check: (other: Width) => Promise<void>) => otherWidths.length > 0
      ? atOtherWidths(page, otherWidths, check) : Promise.resolve();
    const fileFillsEditor = async () => {
      await expect(browser).toBeHidden();
      const bounds = await editor.boundingBox();
      const fileBounds = await content.boundingBox();
      expect(fileBounds.height).toBeGreaterThan(bounds.height - 65);
      expect(fileBounds.width).toBeGreaterThan(bounds.width - 8);
    };
    if (width < 960) {
      await expect(browser).toBeHidden();
      await expect(editor.getByLabel("Open file", { exact: true })).toBeHidden();
      await editor.getByRole("button", { name: "Show files", exact: true }).click();
    }
    await expect(browser).toBeVisible();
    await browser.locator(".vibe64-source-tree__button", { hasText: "app.js" }).click();
    await editor.getByRole("button", { name: "Code", exact: true }).click();
    await expect(content).toContainText("export const ready = true;");
    if (width < 960) {
      await fileFillsEditor();
      // The file filling the editor (File actions and, once its menu closes, Show files act here), then its menu open,
      // then the browser shown (the second file and, later on the same browser, New file act there).
      await atOthers(async (other) => {
        await fileFillsEditor();
        await editor.getByRole("button", { name: "File actions", exact: true }).click({ trial: true });
        await editor.getByRole("button", { name: "Show files", exact: true }).click({ trial: true });
        await expectUsableIn(page, editorRoot, other.name);
      });
      await editor.getByRole("button", { name: "File actions", exact: true }).click();
      await expect(page.getByText("Download file", { exact: true })).toBeVisible();
      await atOthers(async (other) => {
        await expect(page.getByText("Download file", { exact: true })).toBeVisible();
        await expectUsableIn(page, editorRoot, other.name);
      });
      await page.keyboard.press("Escape");
      await editor.getByRole("button", { name: "Show files", exact: true }).click();
      await atOthers(async (other) => {
        await expect(browser).toBeVisible();
        await browser.locator(".vibe64-source-tree__button", { hasText: "another-file-with-a-long-name.js" }).click({ trial: true });
        await browser.getByRole("button", { name: "New file at source root", exact: true }).click({ trial: true });
        await expectUsableIn(page, editorRoot, other.name);
      });
      await browser.locator(".vibe64-source-tree__button", { hasText: "another-file-with-a-long-name.js" }).click();
      await editor.getByRole("button", { name: "Code", exact: true }).click();
      await expect(content).toContainText("export const another = true;");
      await expect(browser).toBeHidden();
    } else {
      await expect(browser).toBeVisible();
    }
    await page.screenshot({ path: testInfo.outputPath(`files-${width}.png`) });
    for (const name of ["Session", "Session Dropzone"]) {
      await page.getByRole("tab", { name, exact: true }).click();
      const area = page.getByRole("region", { name: name === "Session" ? "Session files, read only" : "Session Dropzone", exact: true });
      // The folder's list, where notes.txt is picked.
      await atOthers(async (other) => {
        await area.getByText("notes.txt", { exact: true }).click({ trial: true });
        await expectUsableIn(page, SESSION_AREA, other.name);
      });
      await area.getByText("notes.txt", { exact: true }).click();
      await expect(area.getByRole("button", { name, exact: true }), "the folder's name shows the folder again").toBeVisible();
      const download = area.getByRole("button", { name: "Download file", exact: true });
      await expect(download).toBeVisible();
      await expect(download.locator("svg")).toBeVisible();
      await expect(download).toHaveText(width < 960 ? "" : "Download");
      if (width < 960) {
        await expect(area.getByText(/Session runtime files|Temporary file exchange/u)).toHaveCount(0);
      }
      await page.screenshot({ path: testInfo.outputPath(`files-${name.replaceAll(" ", "-")}-${width}.png`) });
      await atOthers(async (other) => {
        await expect(area.getByRole("button", { name, exact: true }), "the folder's name shows the folder again").toBeVisible();
        await expect(download).toBeVisible();
        await expect(download.locator("svg")).toBeVisible();
        await expect(download).toHaveText("");
        await expect(area.getByText(/Session runtime files|Temporary file exchange/u)).toHaveCount(0);
        await page.screenshot({ path: testInfo.outputPath(`files-${name.replaceAll(" ", "-")}-${other.width}.png`) });
        await download.click({ trial: true });
        await expectUsableIn(page, SESSION_AREA, other.name);
      });
    }
    await page.getByRole("tab", { name: "Repo", exact: true }).click();
    await expect(content).toContainText(width < 960 ? "export const another = true;" : "export const ready = true;");
    if (width < 960) {
      await expect(browser).toBeHidden();
      // The second file open with the browser folded, as the pick left it.
      await atOthers(async (other) => {
        await expect(content).toContainText("export const another = true;");
        await expect(browser).toBeHidden();
        await page.screenshot({ path: testInfo.outputPath(`files-${other.width}.png`) });
      });
      await editor.getByRole("button", { name: "Show files", exact: true }).click();
    }
    await browser.getByRole("button", { name: "New file at source root", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "Path", exact: true }).fill("new-file.js");
    await atOthers(async (other) => {
      await dialog.getByRole("button", { name: "Create", exact: true }).click({ trial: true });
      await expectUsableIn(page, editorRoot, other.name);
    });
    const [createRequest] = await Promise.all([
      page.waitForRequest((request) => request.method() === "POST" && new URL(request.url()).pathname.endsWith("/source-editor/file")),
      dialog.getByRole("button", { name: "Create", exact: true }).click()
    ]);
    expect(createRequest.postDataJSON()).toMatchObject({ path: "new-file.js" });
    await expect(dialog).toBeHidden();
    await expect(editor.getByRole("heading", { name: "new-file.js", exact: true, level: 2 })).toBeVisible();
    await editor.getByRole("button", { name: "Code", exact: true }).click();
    await expect(content).toBeVisible();
    await expect(content.locator(".cm-content")).toHaveText("");
    if (width < 960) {
      await expect(browser).toBeHidden();
    } else {
      await expect(browser).toBeVisible();
    }
    await atOthers(async () => {
      await expect(content).toBeVisible();
      await expect(browser).toBeHidden();
    });
    // Files opens afresh at each other width with its browser folded away.
    for (const other of otherWidths) {
      await page.setViewportSize(other);
      await page.goto(`${BASE_URL}${DASHBOARD_PATH}/files`);
      await expect(editor).toBeVisible();
      await expect(browser).toBeHidden();
      await expect(editor.getByLabel("Open file", { exact: true })).toBeHidden();
      await editor.getByRole("button", { name: "Show files", exact: true }).click({ trial: true });
      await expectUsableIn(page, editorRoot, other.name);
    }
  });
}
