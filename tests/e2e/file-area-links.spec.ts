import path from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { assistantStatusServer, relayConversation } from "./support/assistant-status-server";
import { BASE_URL, DASHBOARD_PATH, directChatSessionId, directChatSessionPayload } from "./support/base-shell-data";
import { mockDirectChatSession } from "./support/base-shell-mocks";
import { fulfillJson, routeApiEndpoint } from "./support/base-shell/http";
import { poll } from "./support/poll";
import { openMenu } from "./support/settled-ui";

// Links to files in a chat open the file in Files, in the area it is in: the
// session's Repo, Session Dropzone and Session (the owner's), and the project's
// Dropzone and Backups. The server's locate answer is mocked here as the
// server gives it (tests/server/fileAreaLinks.unit.test.js proves the server).

const SESSION = directChatSessionId;
const STATE = "/srv/vibe64-state/example";
const SESSION_ROOT = `${STATE}/sessions/active/${SESSION}`;
const SOURCE = `/managed-source/sessions/active/${SESSION}/source`;
const ROOTS: Record<string, string> = {
  repo: SOURCE,
  "drop-zone": `${SESSION_ROOT}/drop-zone`,
  session: SESSION_ROOT,
  "project-drop-zone": `${STATE}/drop-zone`,
  backups: `${STATE}/backups`
};
const VARIABLES: Record<string, string> = { VIBE64_DROP_ZONE: "drop-zone", VIBE64_PROJECT_DROP_ZONE: "project-drop-zone", VIBE64_PROJECT_BACKUPS: "backups" };
const FILES: Record<string, Record<string, string>> = {
  repo: { "README.md": "# Hello\n", "src/app.js": "export const ready = true;\n", "src/lib/util.js": "export const util = 1;\n" },
  "drop-zone": { "reports/q3.csv": "region,total\nnorth,12\n", "notes.txt": "Notes the agent left.\n" },
  session: { "private.txt": "The session's own record.\n" },
  "project-drop-zone": { "brief.md": "# The brief\n" },
  backups: { "db-2026-12-01.sql": "-- nightly dump\n" }
};
// Repo's `inbox` folder is a link to the Session Dropzone, as a project may keep.
const REPO_LINKS: Record<string, string> = { [`${SOURCE}/inbox`]: ROOTS["drop-zone"] };

function kind(area: string, filePath: string) {
  if (!filePath || Object.keys(FILES[area]).some((name) => name.startsWith(`${filePath}/`))) return "directory";
  return filePath in FILES[area] ? "file" : "missing";
}

// What the server answers: the area the path really lands in, among those the caller may open.
function locate(value: string, { session = true, owner = true } = {}) {
  const variable = /^\$(?:\{([A-Z0-9_]+)\}|([A-Z0-9_]+))(?=\/|$)(.*)$/u.exec(value);
  let target = variable ? `${ROOTS[VARIABLES[variable[1] || variable[2]]] ?? "/nowhere"}${variable[3]}`
    : value.startsWith("/") ? value : session ? `${SOURCE}/${value}` : "/nowhere";
  target = path.posix.resolve(target);
  for (const [link, destination] of Object.entries(REPO_LINKS)) {
    if (target === link || target.startsWith(`${link}/`)) target = destination + target.slice(link.length);
  }
  const areas = Object.entries(ROOTS)
    .filter(([area]) => (session || !["repo", "drop-zone", "session"].includes(area)) && (owner || area !== "session"))
    .filter(([, root]) => target === root || target.startsWith(`${root}/`))
    .sort(([, left], [, right]) => right.length - left.length);
  if (!areas.length) {
    const name = path.posix.basename(value) || value;
    return { status: 404, body: { ok: false, code: "vibe64_files_link_outside", error: `“${name}” is not in this session's or this project's Files, so Vibe64 cannot open it.` } };
  }
  const [area, root] = areas[0];
  const filePath = target.slice(root.length).replace(/^\//u, "");
  return { status: 200, body: { ok: true, area, path: filePath, type: kind(area, filePath) } };
}

// One page of a folder, or a file, of a Files area, as its API answers.
function areaAnswer(area: string, operation: string, filePath: string) {
  if (operation === "tree") {
    if (kind(area, filePath) !== "directory") return { status: 400, body: { ok: false, code: "vibe64_invalid_source_editor_folder", error: "Choose a folder." } };
    const prefix = filePath ? `${filePath}/` : "";
    const children = new Map<string, Record<string, unknown>>();
    for (const [name, text] of Object.entries(FILES[area])) {
      if (!name.startsWith(prefix)) continue;
      const [first, ...rest] = name.slice(prefix.length).split("/");
      children.set(first, rest.length ? { type: "directory", name: first, path: `${prefix}${first}` } : { type: "file", name: first, path: `${prefix}${first}`, size: text.length });
    }
    return { status: 200, body: { ok: true, location: ROOTS[area], tree: { type: "directory", name: filePath, path: filePath, loaded: true, hasMore: false, nextOffset: 0, children: [...children.values()] } } };
  }
  if (operation === "file" && filePath in FILES[area]) return { status: 200, body: { ok: true, file: { path: filePath, text: FILES[area][filePath], hash: `hash:${filePath}` } } };
  return { status: 404, body: { ok: false, code: "vibe64_source_editor_not_found", error: "That file is not there." } };
}

type ConversationServer = Awaited<ReturnType<typeof assistantStatusServer>>;

const conversationServers: ConversationServer[] = [];
test.afterEach(async () => {
  await Promise.all(conversationServers.splice(0).map((server) => server.close()));
});

// The main chat's conversation server only answers reads in the tests that do not chat in Colleague or a temporary
// chat: each worker starts one, and each of those tests gives it the reply it shows (mainChat, below) and relays its
// own page to it.
const mainChatTest = test.extend<object, { mainChatServer: ConversationServer }>({
  // Playwright reads a fixture's dependencies from its first parameter, an object pattern; this one has none.
  // eslint-disable-next-line no-empty-pattern
  mainChatServer: [async ({}, use) => {
    const server = await assistantStatusServer({ session: directChatSessionPayload });
    try { await use(server); } finally { await server.close(); }
  }, { scope: "worker" }]
});

// The links an agent writes, one per kind, in one reply of the main chat.
const LINKS = {
  dropZoneFile: ["the Q3 report", `${ROOTS["drop-zone"]}/reports/q3.csv`],
  dropZoneFolder: ["the reports folder", "$VIBE64_DROP_ZONE/reports"],
  projectDropZone: ["the brief", `${ROOTS["project-drop-zone"]}/brief.md`],
  backups: ["last night's backup", "${VIBE64_PROJECT_BACKUPS}/db-2026-12-01.sql"],
  session: ["the session record", `${SESSION_ROOT}/private.txt`],
  repoFile: ["app.js", "src/app.js:1"],
  repoFolder: ["the lib folder", "src/lib"],
  throughLink: ["the notes in inbox", "inbox/notes.txt"],
  outside: ["the system password file", "/etc/passwd"]
};

async function mockSession(page: Page, { owner = true } = {}) {
  await mockDirectChatSession(page);
  const session = {
    ...directChatSessionPayload,
    sourcePath: SOURCE,
    metadata: { source_path: SOURCE, source_kind: "session_clone", source_path_authority: "managed_session_source" }
  };
  await routeApiEndpoint(page, "/vibe64/sessions", (route) => fulfillJson(route, { ok: true, sessions: [session] }));
  await routeApiEndpoint(page, `/vibe64/sessions/${SESSION}`, (route) => fulfillJson(route, session));
  await routeApiEndpoint(page, `/vibe64/sessions/${SESSION}/agent-session`, (route) => fulfillJson(route, { ok: true, agentSession: session.agentSession }));
  await routeApiEndpoint(page, `/vibe64/sessions/${SESSION}/assistant-access`, (route) => fulfillJson(route, { ok: true, available: true, canUse: true }));
  await routeApiEndpoint(page, `/vibe64/sessions/${SESSION}/message-suggestions`, (route) => fulfillJson(route, { ok: true, suggestions: [] }));
  await routeApiEndpoint(page, `/vibe64/sessions/${SESSION}/update-check`, (route) => fulfillJson(route, { ok: true, status: "up-to-date" }));
  await routeApiEndpoint(page, "/vibe64/sessions/current", (route) => fulfillJson(route, { ok: true, sessionId: SESSION }));
  await routeApiEndpoint(page, "/vibe64/pages/stars", (route) => fulfillJson(route, { ok: true, pages: [] }));
  // Repo, through the source editor's own API.
  await routeApiEndpoint(page, `/vibe64/sessions/${SESSION}/source-editor`, async (route) => {
    const url = new URL(route.request().url());
    const operation = url.pathname.split("/").at(-1);
    const filePath = url.searchParams.get("path") || "";
    if (operation === "stars") return fulfillJson(route, { ok: true, files: [{ path: "README.md", available: true }] });
    if (operation === "tree") return fulfillJson(route, { ...areaAnswer("repo", "tree", filePath).body, policy: {} });
    if (operation === "file") return fulfillJson(route, { ok: true, file: { path: filePath, text: FILES.repo[filePath] ?? "", hash: `hash:${filePath}`, language: "javascript" } });
    if (url.pathname.endsWith("changes/stream")) return route.fulfill({ contentType: "text/event-stream", body: ": ready\n\n" });
    return fulfillJson(route, { ok: true, files: [], results: [] });
  }, { children: true });
  // The session's Files areas and its locate.
  await routeApiEndpoint(page, `/vibe64/sessions/${SESSION}/files`, async (route) => {
    const url = new URL(route.request().url());
    const [, area = "", operation = ""] = url.pathname.split(`/sessions/${SESSION}/files`)[1].split("/");
    if (!area) return fulfillJson(route, { ok: true, areas: ["repo", "drop-zone", ...(owner ? ["session"] : [])] });
    if (area === "locate") {
      const answer = locate(url.searchParams.get("path") || "", { owner });
      return route.fulfill({ status: answer.status, json: answer.body });
    }
    const answer = areaAnswer(area, operation, url.searchParams.get("path") || "");
    return route.fulfill({ status: answer.status, json: answer.body });
  }, { prefix: true });
  // The project's Files areas and its locate.
  await routeApiEndpoint(page, "/vibe64/project-files", async (route) => {
    const url = new URL(route.request().url());
    const [, area = "", operation = ""] = url.pathname.split("/project-files")[1].split("/");
    const answer = area === "locate"
      ? locate(url.searchParams.get("path") || "", { session: false })
      : areaAnswer(area, operation, url.searchParams.get("path") || "");
    return route.fulfill({ status: answer.status, json: answer.body });
  }, { children: true });
}

function showReply(server: ConversationServer, text: string) {
  server.state.conversationLog = [{ turnId: "links", assistant: { at: "2026-12-01T08:00:00.000Z", role: "assistant", text } }];
}

// A conversation server of the test's own, for Colleague and the temporary chats, which keep what the test sends.
async function realConversation(page: Page, text: string, options: { temporaryEngineId?: "codex"; colleague?: boolean } = {}) {
  const server = await assistantStatusServer({ session: directChatSessionPayload, ...options });
  conversationServers.push(server);
  await relayConversation(page, server);
  showReply(server, text);
  return server;
}

// The worker's main chat server, showing this test's reply.
async function mainChat(page: Page, server: ConversationServer, text: string) {
  await relayConversation(page, server);
  showReply(server, text);
}

// What the app shows after its own work (its start, Files opening after a click, a chat's reply) is waited for at the
// poll helper's 25 ms. Playwright's own waits (an assertion, an action's wait for its element) recheck at 20, 50, 100
// and 100 ms, then only every 500 ms, so each of those waits saw it up to half a second late. The assertion or action
// after it is unchanged.
const shown = (locator: Locator) => poll(() => locator.first().isVisible()).toBe(true);
const attached = (locator: Locator) => poll(() => locator.count()).toBeGreaterThan(0);
const atUrl = (page: Page, address: RegExp) => poll(() => page.url()).toMatch(address);

const reply = Object.values(LINKS).map(([label, href]) => `- [${label}](${href})`).join("\n");

async function showChat(page: Page) {
  const button = page.getByRole("button", { name: "Show chat", exact: true });
  if (await button.isVisible()) await button.click();
}

async function clickLink(page: Page, [label]: string[]) {
  await showChat(page);
  await clickWhenShown(page.locator(".assistant-transcript").getByRole("link", { name: label, exact: true }));
}

async function clickWhenShown(locator: Locator) {
  await shown(locator);
  await locator.click();
}

function selectedTab(page: Page, name: string) {
  return page.getByRole("tab", { name, exact: true, selected: true });
}

async function expectSelectedTab(page: Page, name: string) {
  await shown(selectedTab(page, name));
  await expect(selectedTab(page, name)).toBeVisible();
}

// An open file: editable text in a writable area, a preview in a read-only one.
async function expectAreaFile(area: Locator, name: string, text: string, { readOnly = false } = {}) {
  await shown(area.getByRole("heading", { name, exact: true }));
  await expect(area.getByRole("heading", { name, exact: true })).toBeVisible();
  const contents = area.getByLabel(`Contents of ${name}`, { exact: true });
  await (readOnly ? expect(contents).toHaveText(text) : expect(contents).toHaveValue(text));
}

async function expectNoSidewaysScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

const sessionFiles = (page: Page) => page.getByLabel("Session files", { exact: true });
const dropZone = (page: Page) => sessionFiles(page).getByLabel("Session Dropzone", { exact: true });
const projectArea = (page: Page, label: string) => page.getByLabel("Project files", { exact: true }).getByLabel(label, { exact: true });
const editor = (page: Page) => page.getByLabel("Session source editor", { exact: true });

// Each kind of link, what it opens, and what is checked there; a case with owner: false runs as a person who does
// not own the session.
const CASES: { name: string; owner?: boolean; run: (page: Page) => Promise<void> }[] = [
  { name: "session-dropzone-file", async run(page) {
    // An absolute path into the Session Dropzone opens the file there, once.
    await clickLink(page, LINKS.dropZoneFile);
    await expectSelectedTab(page, "Session Dropzone");
    await expectAreaFile(dropZone(page), "q3.csv", FILES["drop-zone"]["reports/q3.csv"]);
    await expect(page).not.toHaveURL(/[?&](?:area|path)=/u);
  } },
  { name: "session-dropzone-folder", async run(page) {
    // The coding agent's own name for the folder opens the folder.
    await clickLink(page, LINKS.dropZoneFolder);
    await expectSelectedTab(page, "Session Dropzone");
    await shown(dropZone(page).locator("[aria-current=location]"));
    await expect(dropZone(page).locator("[aria-current=location]")).toHaveText("reports");
    await expect(dropZone(page).getByText("q3.csv", { exact: true })).toBeVisible();
  } },
  { name: "copy-ai-path", async run(page) {
    // Copy AI path copies the open folder, and that path, as a link, opens it again.
    await clickLink(page, LINKS.dropZoneFolder);
    await shown(dropZone(page).locator("[aria-current=location]"));
    await expect(dropZone(page).locator("[aria-current=location]")).toHaveText("reports");
    const more = dropZone(page).getByRole("button", { name: "More folder actions", exact: true });
    if (await more.isVisible()) {
      await more.click();
      await openMenu(page).getByText("Copy AI path", { exact: true }).click();
    } else {
      await dropZone(page).getByRole("button", { name: "Copy AI path", exact: true }).click();
    }
    await shown(page.getByText("AI path copied.", { exact: true }));
    await expect(page.getByText("AI path copied.", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(COPIED_FOLDER);
    await dropZone(page).getByRole("button", { name: "Session Dropzone", exact: true }).click();
    await expect(dropZone(page).locator("[aria-current=location]")).toHaveCount(0);
    await clickLink(page, ["the copied folder"]);
    await shown(dropZone(page).locator("[aria-current=location]"));
    await expect(dropZone(page).locator("[aria-current=location]")).toHaveText("reports");
  } },
  { name: "project-dropzone", async run(page) {
    await clickLink(page, LINKS.projectDropZone);
    await atUrl(page, /\/dashboard\/project-files(?:\?|$)/u);
    await expect(page).toHaveURL(/\/dashboard\/project-files(?:\?|$)/u);
    await expectSelectedTab(page, "Project Dropzone");
    await expectAreaFile(projectArea(page, "Project Dropzone"), "brief.md", FILES["project-drop-zone"]["brief.md"]);
    await expect(page).not.toHaveURL(/[?&](?:area|path)=/u);
  } },
  { name: "project-backups", async run(page) {
    await clickLink(page, LINKS.backups);
    await atUrl(page, /\/dashboard\/project-files(?:\?|$)/u);
    await expect(page).toHaveURL(/\/dashboard\/project-files(?:\?|$)/u);
    await expectSelectedTab(page, "Project Backups");
    await expectAreaFile(projectArea(page, "Project Backups"), "db-2026-12-01.sql", FILES.backups["db-2026-12-01.sql"]);
  } },
  { name: "session-area", async run(page) {
    // The owner's Session area, read only.
    await clickLink(page, LINKS.session);
    await expectSelectedTab(page, "Session");
    await expectAreaFile(sessionFiles(page).getByLabel("Session files, read only", { exact: true }), "private.txt", FILES.session["private.txt"], { readOnly: true });
  } },
  { name: "session-area-as-non-owner", owner: false, async run(page) {
    // The Session area is the owner's: for anyone else a link into it is outside their Files, and stays put.
    const before = page.url();
    await clickLink(page, LINKS.session);
    const refusal = page.getByText("“private.txt” is not in this session's or this project's Files, so Vibe64 cannot open it.", { exact: true });
    await shown(refusal);
    await expect(refusal).toBeVisible();
    expect(page.url()).toBe(before);
    // Their Session Dropzone still opens, and the session's Files have no Session tab for them.
    await clickLink(page, LINKS.dropZoneFile);
    await expectSelectedTab(page, "Session Dropzone");
    await expectAreaFile(dropZone(page), "q3.csv", FILES["drop-zone"]["reports/q3.csv"]);
    await expect(sessionFiles(page).getByRole("tab", { name: "Session", exact: true })).toHaveCount(0);
  } },
  { name: "repo-file", async run(page) {
    await clickLink(page, LINKS.repoFile);
    await expectSelectedTab(page, "Repo");
    // The file's header and its Interface both name it; its source view holds its text.
    await shown(editor(page).getByRole("heading", { name: "app.js", exact: true }));
    await expect(editor(page).getByRole("heading", { name: "app.js", exact: true }).first()).toBeVisible();
    await clickWhenShown(editor(page).getByRole("button", { name: "Code", exact: true }));
    await shown(editor(page).locator(".cm-content"));
    await expect(editor(page).locator(".cm-content")).toContainText(FILES.repo["src/app.js"].trim());
  } },
  { name: "repo-folder", async run(page) {
    await clickLink(page, LINKS.repoFolder);
    await expectSelectedTab(page, "Repo");
    await shown(editor(page).locator(".vibe64-source-tree__button").filter({ hasText: "util.js" }));
    await expect(editor(page).locator(".vibe64-source-tree__button").filter({ hasText: "util.js" })).toBeVisible();
  } },
  { name: "through-repo-link", async run(page) {
    // A folder in Repo that links to the Session Dropzone opens there.
    await clickLink(page, LINKS.throughLink);
    await expectSelectedTab(page, "Session Dropzone");
    await expectAreaFile(dropZone(page), "notes.txt", FILES["drop-zone"]["notes.txt"]);
  } },
  { name: "outside-refused", async run(page) {
    // A path outside every area says so and stays put.
    const before = page.url();
    await clickLink(page, LINKS.outside);
    const refusal = page.getByText("“passwd” is not in this session's or this project's Files, so Vibe64 cannot open it.", { exact: true });
    await shown(refusal);
    await expect(refusal).toBeVisible();
    expect(page.url()).toBe(before);
  } }
];
const COPIED_FOLDER = `${ROOTS["drop-zone"]}/reports`;

for (const width of [390, 1280]) {
  for (const scheme of ["light", "dark"] as const) {
    for (const { name, owner = true, run } of CASES) {
      mainChatTest(`@file-links ${name} at ${width}px in ${scheme}`, async ({ page, context, mainChatServer }, testInfo) => {
        page.setDefaultTimeout(15_000);
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme: scheme });
        await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: BASE_URL });
        await mockSession(page, { owner });
        await mainChat(page, mainChatServer, `Here is everything:\n\n${reply}\n- [the copied folder](${COPIED_FOLDER})`);
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        try {
          await page.goto(`${BASE_URL}${DASHBOARD_PATH}`);
          await expect(page.locator(`.v-theme--${scheme}`).first()).toBeAttached();
          await attached(page.getByLabel("Message AI assistant"));
          await expect(page.getByLabel("Message AI assistant")).toBeAttached();
          await run(page);
          await expectNoSidewaysScroll(page);
          expect(errors).toEqual([]);
        } catch (error) {
          await page.screenshot({ path: testInfo.outputPath(`${name}-${width}-${scheme}-failed.png`), animations: "disabled" }).catch(() => {});
          throw error;
        }
      });
    }
  }
}

// The other chats a file link can be in: Colleague's, an AI task's and a
// temporary chat. The AI's reply in each holds a Session Dropzone link, which
// opens the file in Files, in front of the chat it was clicked in.
const OTHER_CHAT_REPLY = `The report is ready: [the Q3 report](${ROOTS["drop-zone"]}/reports/q3.csv).`;

// Colleague's model at colleague.invalid answers here, in this process, with
// the reply; every other request is the original fetch's.
function answerColleagueModel(reply: string) {
  const original = globalThis.fetch;
  const frame = (delta: Record<string, unknown>, finishReason: string | null = null) =>
    `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(input instanceof Request ? input.url : String(input)).origin !== "http://colleague.invalid") return original(input, init);
    return new Response(frame({ role: "assistant", content: reply }) + frame({}, "stop"), { headers: { "content-type": "text/event-stream" } });
  };
  return () => { globalThis.fetch = original; };
}

const OTHER_CHATS: {
  name: string;
  server: { temporaryEngineId?: "codex"; colleague?: boolean };
  // Before the page opens: what its address adds.
  prepare?: (server: ConversationServer) => Promise<string>;
  // Brings the AI's reply into the chat, and returns the chat.
  reply: (page: Page, server: ConversationServer, width: number) => Promise<Locator>;
}[] = [
  { name: "colleague", server: { colleague: true }, async reply(page, _server, width) {
    await clickWhenShown(page.getByRole("button", { name: "Open Colleague", exact: true }));
    // Below 600px a full-screen dialog, from 600px a drawer beside the page.
    const panel = width < 600
      ? page.getByRole("dialog", { name: "Colleague conversation", exact: true })
      : page.locator(".v-navigation-drawer--active").filter({ has: page.locator(".vibe64-colleague") });
    await shown(panel.getByLabel("Message Colleague", { exact: true }));
    await panel.getByLabel("Message Colleague", { exact: true }).fill("Where is the Q3 report?");
    await panel.getByRole("button", { name: "Send to Colleague", exact: true }).click();
    return panel;
  } },
  { name: "ai-task", server: { temporaryEngineId: "codex" }, async prepare(server) {
    server.temporary!.captured.nativeTurn = () => ({ status: "inProgress" });
    const { task } = await server.aiTasks.start("colleague", { message: "Find the Q3 report." });
    return `?aiTask=${encodeURIComponent(task.id)}`;
  }, async reply(page, server) {
    const window = page.locator("[data-vibe64-ai-task]");
    await poll(() => window.getAttribute("data-vibe64-ai-task-phase")).toBe("working");
    await expect(window).toHaveAttribute("data-vibe64-ai-task-phase", "working");
    const { captured } = server.temporary!;
    await poll(() => captured.startedTurns).toBeGreaterThan(0);
    await server.temporary!.endNativeTurn(new URL(page.url()).searchParams.get("aiTask") || "", { text: OTHER_CHAT_REPLY, message: OTHER_CHAT_REPLY });
    await server.aiTasks.settled();
    // The window opens on its Progress; the AI's reply is in its Chat.
    await clickWhenShown(window.getByRole("tab", { name: /^Chat\b/u }));
    return window;
  } },
  { name: "temporary-chat", server: { temporaryEngineId: "codex" }, async prepare(server) {
    server.temporary!.captured.nativeTurn = () => ({ status: "inProgress" });
    await server.temporary!.seed([{ conversationId: "links", title: "Links", draft: "", agentSettings: {} }]);
    return "";
  }, async reply(page, server) {
    await showChat(page);
    // The chat's header shows Open temporary AI, or keeps it in Session actions when narrow.
    const open = page.getByRole("button", { name: /^Open temporary AI(?::|$)/u });
    const actions = page.getByRole("button", { name: /^Session actions(?::|$)/u });
    await shown(open.or(actions));
    await expect(open.or(actions).first()).toBeVisible();
    if (await open.isVisible()) await open.click();
    else {
      await actions.click();
      await page.locator("[data-vibe64-temporary-ai-action]").click();
    }
    const workspace = page.getByRole("region", { name: "Temporary AI workspace", exact: true });
    await shown(workspace.getByLabel("Message temporary AI"));
    await workspace.getByLabel("Message temporary AI").fill("Where is the Q3 report?");
    await workspace.getByRole("button", { name: "Send message", exact: true }).click();
    // The AI's turn has started before it ends.
    await poll(() => server.temporary!.captured.startedTurns).toBe(1);
    await server.temporary!.endNativeTurn("links", { text: OTHER_CHAT_REPLY, message: OTHER_CHAT_REPLY });
    return workspace;
  } }
];

for (const width of [390, 1280]) {
  for (const scheme of ["light", "dark"] as const) {
    for (const chat of OTHER_CHATS) {
      test(`@file-links ${chat.name} a Session Dropzone link in this chat opens the file at ${width}px in ${scheme}`, async ({ page }, testInfo) => {
        page.setDefaultTimeout(15_000);
        await page.setViewportSize({ width, height: 900 });
        await page.emulateMedia({ colorScheme: scheme });
        await mockSession(page);
        const server = await realConversation(page, "Nothing here.", chat.server);
        const restoreModel = chat.server.colleague ? answerColleagueModel(OTHER_CHAT_REPLY) : () => {};
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        try {
          const query = await chat.prepare?.(server) || "";
          await page.goto(`${BASE_URL}${DASHBOARD_PATH}${query}`);
          await expect(page.locator(`.v-theme--${scheme}`).first()).toBeAttached();
          const where = await chat.reply(page, server, width);
          await clickWhenShown(where.locator(".assistant-transcript").getByRole("link", { name: "the Q3 report", exact: true }));
          await expectSelectedTab(page, "Session Dropzone");
          await expectAreaFile(dropZone(page), "q3.csv", FILES["drop-zone"]["reports/q3.csv"]);
          // In front: nothing covers the file it opened.
          await dropZone(page).getByRole("heading", { name: "q3.csv", exact: true }).click({ trial: true, timeout: 5_000 });
          await expect(page).not.toHaveURL(/[?&](?:area|path)=/u);
          await expectNoSidewaysScroll(page);
          expect(errors).toEqual([]);
        } catch (error) {
          await page.screenshot({ path: testInfo.outputPath(`${chat.name}-link-${width}-${scheme}-failed.png`), animations: "disabled" }).catch(() => {});
          throw error;
        } finally {
          restoreModel();
        }
      });
    }
  }
}

// Colleague's Previous conversations cover the page (full screen on a phone,
// a dialog beside it): a file link in an earlier conversation opens the file
// in front, and Previous conversations reopen where the person was.
for (const width of [390, 1280]) {
  for (const scheme of ["light", "dark"] as const) {
    test(`@file-links colleague-history a Session Dropzone link in Colleague's previous conversations opens the file at ${width}px in ${scheme}`, async ({ page }, testInfo) => {
      page.setDefaultTimeout(15_000);
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      await mockSession(page);
      await realConversation(page, "Nothing here.", { colleague: true });
      // The earlier conversation, read-only, as Colleague's history routes answer it.
      await page.route(/\/api\/vibe64\/colleague\/conversations\/history(?:\/page)?(?:\?|$)/u, (route) => {
        const url = new URL(route.request().url());
        return route.fulfill({ json: url.pathname.endsWith("/page")
          ? { ok: true, id: "earlier", readOnly: true, pagination: { hasMoreBefore: false, nextBeforeTurnId: "" }, unconfirmedMessages: [],
            conversationLog: [{ turnId: "earlier-1", assistant: { at: "2026-11-30T09:00:00.000Z", role: "assistant", text: OTHER_CHAT_REPLY } }] }
          : { ok: true, conversations: [{ conversationId: "earlier", archivedAt: "2026-11-30T09:00:00Z", unconfirmedCount: 0 }], nextOffset: null, hasMore: false } });
      });
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const launcher = page.getByRole("button", { name: /^(?:Open|Reopen) Colleague/u });
      const history = page.getByRole("dialog", { name: "Previous conversations conversation", exact: true });
      const earlierLink = history.locator(".assistant-transcript").getByRole("link", { name: "the Q3 report", exact: true });
      try {
        await page.goto(`${BASE_URL}${DASHBOARD_PATH}`);
        await expect(page.locator(`.v-theme--${scheme}`).first()).toBeAttached();
        await clickWhenShown(launcher);
        await clickWhenShown(page.getByRole("button", { name: "Previous conversations", exact: true }));
        await clickWhenShown(history.getByRole("button", { name: /0 unconfirmed/u }));
        await clickWhenShown(earlierLink);
        await expectSelectedTab(page, "Session Dropzone");
        await expectAreaFile(dropZone(page), "q3.csv", FILES["drop-zone"]["reports/q3.csv"]);
        // In front: nothing covers the file it opened.
        await dropZone(page).getByRole("heading", { name: "q3.csv", exact: true }).click({ trial: true, timeout: 5_000 });
        await expectNoSidewaysScroll(page);
        // Back in Colleague, Previous conversations open on the same earlier conversation.
        if (width < 600) await clickWhenShown(launcher);
        await clickWhenShown(page.getByRole("button", { name: "Previous conversations", exact: true }));
        await shown(earlierLink);
        await expect(earlierLink).toBeVisible();
        expect(errors).toEqual([]);
      } catch (error) {
        await page.screenshot({ path: testInfo.outputPath(`colleague-history-link-${width}-${scheme}-failed.png`), animations: "disabled" }).catch(() => {});
        throw error;
      }
    });
  }
}

for (const width of [390, 1280]) {
  for (const scheme of ["light", "dark"] as const) {
    mainChatTest(`@file-links archived-chat a link in an archived session's chat opens the project's file at ${width}px in ${scheme}`, async ({ page, mainChatServer }, testInfo) => {
      page.setDefaultTimeout(15_000);
      await page.setViewportSize({ width, height: 900 });
      await page.emulateMedia({ colorScheme: scheme });
      await mockSession(page);
      await mainChat(page, mainChatServer, "Nothing here.");
      const archived = { ...directChatSessionPayload, sessionId: "archived-1", status: "archived", archivedAt: "2026-11-30T10:00:00.000Z", sourcePath: "" };
      await routeApiEndpoint(page, "/vibe64/sessions/archived-1", (route) => fulfillJson(route, archived));
      // An archived session's own areas went with its archive: only the project's remain.
      await routeApiEndpoint(page, "/vibe64/sessions/archived-1/files/locate", (route) => {
        const answer = locate(new URL(route.request().url()).searchParams.get("path") || "", { session: false });
        return route.fulfill({ status: answer.status, json: answer.body });
      });
      await routeApiEndpoint(page, "/vibe64/sessions/archived-1/conversation-log", (route) => fulfillJson(route, {
        ok: true, pagination: { count: 1, totalTurnCount: 1 },
        conversationLog: [{ turnId: "old", assistant: { at: "2026-11-30T09:00:00.000Z", role: "assistant", text: `See [the brief](${ROOTS["project-drop-zone"]}/brief.md).` } }]
      }));
      // Listening before the page loads, so an error while History loads the archived chat fails the test too.
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      try {
        await page.goto(`${BASE_URL}${DASHBOARD_PATH}/history/archived-1`);
        // On a phone the chat stays in front; History is on the project side.
        if (width < 600) await clickWhenShown(page.getByRole("button", { name: "Show project", exact: true }));
        await clickWhenShown(page.locator(".studio-archived-session-detail__conversation .assistant-transcript").getByRole("link", { name: "the brief", exact: true }));
        await atUrl(page, /\/dashboard\/project-files(?:\?|$)/u);
        await expect(page).toHaveURL(/\/dashboard\/project-files(?:\?|$)/u);
        await expectSelectedTab(page, "Project Dropzone");
        await expectAreaFile(page.getByLabel("Project files", { exact: true }).getByLabel("Project Dropzone", { exact: true }), "brief.md", FILES["project-drop-zone"]["brief.md"]);
        await expectNoSidewaysScroll(page);
        expect(errors).toEqual([]);
      } catch (error) {
        await page.screenshot({ path: testInfo.outputPath(`archived-chat-link-${width}-${scheme}-failed.png`), animations: "disabled" }).catch(() => {});
        throw error;
      }
    });
  }
}
