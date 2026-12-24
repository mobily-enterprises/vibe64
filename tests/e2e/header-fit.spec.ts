import { expect, test, type Page } from "@playwright/test";

import {
  BASE_URL,
  directChatSessionId,
  directChatSessionPayload,
  readyProjectSelectionPayload
} from "./support/base-shell-data";
import { mockProjectGateReady } from "./support/base-shell-mocks";
import { fulfillJson, routeApiEndpoint } from "./support/base-shell/http";
import { unusableControls } from "./support/other-widths";

// The editor's two header rows hold whatever they must at every width: the app bar (the project's name, the session
// controls placed beside it, the account) and the session header (the session names, Save, the session's status chips
// and its actions). Filled with their longest real contents, neither row nor the page scrolls sideways, nothing in them
// overlaps or is cut off by a box around it, and every control in them is on screen and answers its own press. What
// grows gives way: a label ends in an ellipsis, and the session's actions move into Session actions.

const WIDTHS = [360, 600, 840, 1280];

// GitHub logins are at most 39 characters.
const LONG_LOGIN = "a-contributor-with-the-longest-login-xy";
// A project's slug, its name in the app bar, is at most 48 characters.
const LONG_PROJECT = "customer-loyalty-and-rewards-for-every-region-eu";
const SESSION_NAMES = [
  "Refactor the checkout's payment confirmation for every region",
  "Translate the onboarding emails and their settings pages",
  "Investigate the slow nightly import of supplier price lists"
];
const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

// Two private values asked: cards in the chat, never in the header.
const SECRET_QUESTIONS = { schema: "vibe64.secret-questions.v1", questions: [
  { name: "PAYMENTS_API_KEY", label: "The payment provider's sandbox key", state: "asked", askedAt: minutesAgo(5), askedBy: "agent" },
  { name: "MAPS_API_KEY", label: "The maps service's key", state: "asked", askedAt: minutesAgo(4), askedBy: "agent" }
] };

// Every session holds everything, so the session the page selects is the fullest.
function session(index: number) {
  const sessionId = index === 0 ? directChatSessionId : `2026-05-12_01-0${index + 2}-00`;
  const root = `/workspace/vibe64-local-editor/state/projects/example-target-app-test/sessions/active/${sessionId}`;
  return {
    ...directChatSessionPayload,
    agentSession: { ...directChatSessionPayload.agentSession, workdir: `${root}/source` },
    manifest: { ...directChatSessionPayload.manifest, sessionId },
    metadata: {
      source_remote_url: `https://github.com/example/${LONG_PROJECT}.git`,
      session_git_command_actor_user_key: LONG_LOGIN,
      secret_questions: JSON.stringify(SECRET_QUESTIONS)
    },
    // Every session action: Renew is offered, the session can be pinned, and its workspace has setup steps.
    renewalAdvisory: { reason: "This conversation is approaching its safe context limit.", recommended: true, severity: "consider" },
    sessionId,
    sessionName: SESSION_NAMES[index],
    sessionRoot: root,
    sourcePath: `${root}/source`,
    stateRoot: `${root}/state`,
    workspaceSetup: { status: "succeeded", updatedAt: minutesAgo(60) }
  };
}

// The fullest editor: a long project name on a local checkout with a GitHub repository (its branch control, Create
// pull request), and three sessions with long names, each with its GitHub actor, two private values asked (in the chat),
// three messages waiting for the owner's approval and every session action.
async function mockFullestEditor(page: Page) {
  await mockProjectGateReady(page);
  // The project's slug is its name in the app bar.
  const project = { ...readyProjectSelectionPayload.currentProject, name: LONG_PROJECT, slug: LONG_PROJECT, runtime: { open: true },
    repositoryMode: "local_source", githubRepository: { fullName: `example/${LONG_PROJECT}` } };
  await routeApiEndpoint(page, "/vibe64/projects", (route) => fulfillJson(route, { ...readyProjectSelectionPayload,
    currentProject: project, projects: [project] }));
  await routeApiEndpoint(page, "/vibe64/repository/remote", (route) => fulfillJson(route, { ok: true, branch: "main",
    remotes: [{ name: "origin" }], upstream: "origin/main", push: "origin/main", incoming: 12, outgoing: 3 }));
  const sessions = [0, 1, 2].map(session);
  await routeApiEndpoint(page, "/vibe64/sessions", async (route) => {
    const url = new URL(route.request().url());
    const method = route.request().method();
    const sessionId = decodeURIComponent(url.pathname.match(/\/sessions\/([^/]+)/u)?.[1] || "");
    const reply = (payload: Record<string, unknown>) => fulfillJson(route, { ok: true, ...payload });
    if (method === "GET" && url.pathname.endsWith("/assistant-access")) return reply({ available: true, canUse: true, ownerOnly: false });
    if (method === "PUT" && url.pathname.endsWith("/current")) return reply({ sessionId: directChatSessionId });
    if (method === "GET" && url.pathname.endsWith("/conversation-log")) {
      return reply({ conversationLog: [], pagination: { count: 0, hasMoreBefore: false, limit: 20, totalTurnCount: 0 }, sessionId });
    }
    if (method === "GET" && url.pathname.endsWith("/work")) {
      return reply({ destination: { sessionId, mode: "github", repository: `example/${LONG_PROJECT}`, branch: "main" },
        operation: null, unsaved: true, updateOperation: null });
    }
    if (method === "GET" && url.pathname.endsWith("/renewal")) return reply({ renewal: null, viewerScope: `viewer-v1-${"1".repeat(32)}` });
    if (method === "GET" && url.pathname.endsWith("/main-chat-approvals")) {
      return reply({ owner: true, entries: [1, 2, 3].map((n) => ({ id: `approval-${n}`, status: "waiting", text: `Message ${n}`,
        sender: { id: `member-${n}`, displayName: `Member ${n}` }, createdAt: minutesAgo(n), updatedAt: minutesAgo(n) })) });
    }
    if (method === "GET" && url.pathname.endsWith("/temporary-conversations")) return reply({ conversations: [] });
    if (method === "GET" && /\/sessions\/[^/]+$/u.test(url.pathname)) {
      return reply(sessions.find((entry) => entry.sessionId === sessionId) || sessions[0]);
    }
    if (method === "GET" && /\/sessions\/?$/u.test(url.pathname)) {
      return reply({ creation: { canCreate: true, mode: "direct", showCreateAction: true },
        limits: { openSessionCount: sessions.length }, sessions });
    }
    return reply({});
  }, { prefix: true });
}

const APP_BAR = "[data-testid=jskit-shell-app-bar]";
const SESSION_HEADER = ".studio-autopilot__session-header";
// The rows that lay out the headers' items, each of which must hold its items without scrolling sideways.
const ROWS = [APP_BAR, ".studio-home-shell-heading", ".studio-home-shell-title-area", "#studio-home-shell-github-actor",
  SESSION_HEADER, ".studio-ai-sessions__toolbar", ".studio-ai-sessions__tabs", ".studio-autopilot__header-actions"];

/**
 * Every way the header rows do not fit at this width: the page or a row scrolling sideways, an item drawing its contents
 * past its own edge or cut off by a box around it, and two items over each other. Empty when the rows fit.
 */
async function headerMisfits(page: Page): Promise<string[]> {
  return page.evaluate(([rows, roots]) => {
    const problems: string[] = [];
    const scroller = document.scrollingElement!;
    if (scroller.scrollWidth > window.innerWidth + 1) problems.push(`the page scrolls sideways: ${scroller.scrollWidth}px in ${window.innerWidth}px`);
    for (const selector of rows) {
      for (const row of document.querySelectorAll<HTMLElement>(selector)) {
        if (!row.checkVisibility()) continue;
        if (row.scrollWidth > row.clientWidth + 1) problems.push(`${selector} holds ${row.scrollWidth}px in ${row.clientWidth}px`);
      }
    }
    const describe = (element: Element) => `${element.tagName.toLowerCase()}.${[...element.classList].slice(0, 2).join(".")} "${
      (element.getAttribute("aria-label") || element.textContent || "").trim().replace(/\s+/gu, " ").slice(0, 40)}"`;
    for (const rootSelector of roots) {
      const root = document.querySelector(rootSelector);
      if (!root) continue;
      const items = [...root.querySelectorAll<HTMLElement>("button, a[href], [role=button], [role=status], .v-chip, h1")]
        .filter((element) => element.checkVisibility({ visibilityProperty: true }) && element.getBoundingClientRect().width > 0);
      for (const item of items) {
        const box = item.getBoundingClientRect();
        // An item squeezed below its own contents draws them past its edge, over its neighbours.
        for (const part of item.children) {
          const edge = part.getBoundingClientRect();
          if (edge.width > 0 && (edge.left < box.left - 1 || edge.right > box.right + 1)) {
            problems.push(`${describe(item)} draws ${describe(part)} past its own edge`);
          }
        }
        for (let parent = item.parentElement; parent && parent !== root.parentElement; parent = parent.parentElement) {
          if (getComputedStyle(parent).overflowX === "visible") continue;
          const clip = parent.getBoundingClientRect();
          if (box.left < clip.left - 1 || box.right > clip.right + 1) {
            problems.push(`${describe(item)} is cut off by ${describe(parent)}`);
            break;
          }
        }
      }
      items.forEach((item, index) => {
        const a = item.getBoundingClientRect();
        for (const other of items.slice(index + 1)) {
          // A badge sits on the corner of what it counts.
          const badge = item.closest(".v-badge");
          if (item.contains(other) || other.contains(item) || (badge && badge === other.closest(".v-badge"))) continue;
          const b = other.getBoundingClientRect();
          const width = Math.min(a.right, b.right) - Math.max(a.left, b.left);
          const height = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
          if (width > 1 && height > 1) problems.push(`${describe(item)} overlaps ${describe(other)}`);
        }
      });
    }
    return problems;
  }, [ROWS, [APP_BAR, SESSION_HEADER]] as const);
}

for (const width of WIDTHS) {
  test(`@header-fit the header rows hold their fullest contents at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 800 });
    await mockFullestEditor(page);
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const chat = page.getByRole("region", { name: "Session chat" });
    const showChat = page.getByRole("button", { name: "Show chat", exact: true });
    const header = page.locator(SESSION_HEADER);
    for (const scheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme: scheme });
      if (scheme === "light") await page.goto(`${BASE_URL}/app/project/${LONG_PROJECT}`);
      else await page.reload();
      await expect(chat.or(showChat).first()).toBeVisible();
      if (await showChat.isVisible()) await showChat.click();
      await expect(chat).toBeVisible();
      // The fullest contents are all shown: three sessions, the GitHub actor and the messages waiting for approval; the
      // private values asked are cards in the chat, and nothing of them is in the header.
      await expect(header.locator(".studio-ai-sessions__tab")).toHaveCount(3);
      await expect(page.locator("#studio-home-shell-github-actor .studio-home-shell-session-github-actor")).toBeVisible();
      await expect(page.locator("[data-vibe64-secret-question]")).toHaveCount(2);
      await expect(page.getByLabel("Value for PAYMENTS_API_KEY")).toBeVisible();
      await expect(header).not.toContainText(/private value/iu);
      await expect(header.locator(".studio-autopilot__approvals-chip")).toHaveAttribute("aria-label", "3 messages waiting for your approval");
      await page.screenshot({ path: info.outputPath(`header-${width}-${scheme}.png`), animations: "disabled" });
      expect.soft({ width, scheme, misfits: await headerMisfits(page) }).toEqual({ width, scheme, misfits: [] });
      // A status chip the header keeps shows its whole label, to a fraction of a pixel (less ends it in an ellipsis);
      // one without the room waits in Session actions.
      const cut = await header.locator("[data-vibe64-header-status]").evaluateAll((chips) => chips
        .filter((chip) => chip.checkVisibility({ visibilityProperty: true }))
        .map((chip) => chip.querySelector<HTMLElement>(".studio-autopilot__status-label")!)
        .map((label) => {
          const text = document.createRange();
          text.selectNodeContents(label);
          return { label: label.textContent, shown: label.getBoundingClientRect().width, whole: text.getBoundingClientRect().width };
        })
        .filter(({ shown, whole }) => whole > shown + 0.01)
        .map(({ label, shown, whole }) => `${label} shows ${shown}px of ${whole}px`));
      expect.soft({ width, scheme, cut }).toEqual({ width, scheme, cut: [] });
      for (const root of [APP_BAR, SESSION_HEADER]) {
        expect.soft({ width, scheme, root, unusable: await unusableControls(page, root) }).toEqual({ width, scheme, root, unusable: [] });
      }
      // A status chip the header has no room for waits in Session actions, whose name says so and whose menu opens it.
      const away: string[] = [];
      for (const status of ["approvals"]) {
        if (!await header.locator(`[data-vibe64-header-status=${status}]`).isVisible()) away.push(status);
      }
      // Every session action is offered, in the header or in Session actions: without all five the header is not full.
      const actions = new Set(await header.locator("[data-vibe64-header-action]").evaluateAll((elements) => elements
        .map((element) => (element as HTMLElement).dataset.vibe64HeaderAction)));
      const sessionActions = header.getByRole("button", { name: /^Session actions/u });
      if (away.length || await sessionActions.isVisible()) {
        if (away.length) await expect(sessionActions).toHaveAccessibleName(/^Session actions: .*waiting for your approval/u);
        await sessionActions.click();
        for (const status of away) {
          await expect(page.locator(`.v-overlay--active [data-vibe64-header-status-item=${status}]`)).toBeVisible();
        }
        await expect(page.getByRole("list", { name: "Session actions" })).toBeVisible();
        for (const action of await page.locator(".v-overlay--active [data-vibe64-header-action-item]").evaluateAll((elements) =>
          elements.map((element) => (element as HTMLElement).dataset.vibe64HeaderActionItem))) actions.add(action);
        await page.screenshot({ path: info.outputPath(`header-${width}-${scheme}-session-actions.png`), animations: "disabled" });
        expect.soft({ width, scheme, menu: await unusableControls(page, SESSION_HEADER) }).toEqual({ width, scheme, menu: [] });
        await page.keyboard.press("Escape");
        await expect(page.getByRole("list", { name: "Session actions" })).toHaveCount(0);
      }
      expect.soft({ width, scheme, actions: [...actions].sort() }).toEqual({ width, scheme,
        actions: ["pin", "prepare-workspace", "pull-request", "renew", "temporary-ai"] });
    }
    expect(errors).toEqual([]);
  });
}
