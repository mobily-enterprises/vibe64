import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import fastifyWebsocket from "@fastify/websocket";
import { chromium } from "@playwright/test";
import Fastify from "fastify";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createCapabilityHttpRuntime } from "@jskit-ai/kernel/server/http";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { REFUSED_EXIT } from "@local/vibe64-browser-loan/server/command-group";
import { createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { currentActorUser } from "@local/vibe64-execution/server";

import { Vibe64BrowserLoanFeature } from "../../packages/vibe64-browser-loan/src/server/Vibe64BrowserLoanFeature.js";
import { EDITOR_WEBSOCKET_OPTIONS } from "../../server/lib/editorSockets.js";
import { requireLocalAccessToken } from "../../server/lib/localAccess.js";

// The browser loan from start to finish in a real Chromium with the Vibe64 extension loaded unpacked, against a local
// editor: the editor's browser-loan feature as the local editor composes it (no host hooks: the person at this computer
// lends, "until I stop it" included), its routes and socket on Fastify behind the local access gate with this start's
// key, under public's action policy, with the editor's project selected as a local editor selects it. The person opens
// a session page at the address with the key, as Vibe64 prints it; the page runs the client's own loan composable
// (useBrowserLoan.js), whose Lend asks the routes and pairs with the extension from the page, since the page is on
// 127.0.0.1, which the extension's manifest lists. The person allows the pairing in the extension's own window, and the
// session's AI drives the browser through the `browser` helper group: it opens a page the test serves (the site prompt,
// answered "Always allow this site"), screenshots it, is declined typing into a password field, is refused the cookies,
// is refused a site the person blocks, and once the person stops the loan from the page every command is refused.

const LOAN_SOURCE = fileURLToPath(new URL("../../packages/vibe64-browser-loan/", import.meta.url));
const EXTENSION_ROOT = path.join(LOAN_SOURCE, "extension");
const EXTENSION_ID = "dpimmodjlbmplcjnlbmkkkhakchfnmna";
const SESSION = "2026-12-13_09-15-00";
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// The lender: the local editor's own account, the actor its session's helper commands carry.
const LENDER = currentActorUser().username;

const PAGES = {
  "/page.html": "<!doctype html><title>Lent page</title><body style=\"background:#6750a4;color:#fff\"><h1>Lent page</h1></body>",
  "/password.html": "<!doctype html><title>Sign in</title><body><label>Password <input id=\"pw\" type=\"password\" "
    + "autocomplete=\"current-password\"></label></body>"
};

// The session page's client code: the loan composable and the modules it imports, served as the browser loads them.
// The page's HTTP client is fetch with the page's own cookie (the web client's CSRF and retries are not the loan's),
// and realtime is left out: the page reads the loan again itself.
const requireHere = createRequire(import.meta.url);
const CLIENT_FILES = {
  "/session/vue.js": requireHere.resolve("vue/dist/vue.esm-browser.prod.js"),
  "/session/normalize.js": fileURLToPath(import.meta.resolve("@jskit-ai/kernel/shared/support/normalize")),
  "/src/lib/vibe64ApiResponses.js": fileURLToPath(new URL("../../src/lib/vibe64ApiResponses.js", import.meta.url)),
  "/session/loan/client/useBrowserLoan.js": path.join(LOAN_SOURCE, "src/client/useBrowserLoan.js"),
  "/session/loan/client/clockTime.js": path.join(LOAN_SOURCE, "src/client/clockTime.js"),
  "/session/loan/shared/browserExtension.js": path.join(LOAN_SOURCE, "src/shared/browserExtension.js")
};
const CLIENT_TEXTS = {
  "/session/httpClient.js": `export function getHttpWebClient() {
  return {
    async request(url, { method = "GET", body } = {}) {
      const sent = body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
      const response = await fetch(url, { method, credentials: "same-origin", ...sent });
      const answer = await response.json();
      return response.ok ? answer : { ...answer, ok: false };
    }
  };
}`,
  "/session/useRealtimeEvent.js": "export function useRealtimeEvent() {}"
};
const IMPORT_MAP = JSON.stringify({ imports: {
  vue: "/session/vue.js",
  "@jskit-ai/http-web/client/lib/httpClient": "/session/httpClient.js",
  "@jskit-ai/realtime/client/composables/useRealtimeEvent": "/session/useRealtimeEvent.js",
  "@jskit-ai/kernel/shared/support/normalize": "/session/normalize.js"
} });

function sessionPage(projectSlug) {
  return `<!doctype html><html lang="en"><head><title>Session</title>
<script type="importmap">${IMPORT_MAP}</script></head>
<body><button id="lend" type="button" disabled>Lend my browser</button>
<script type="module">
import { useBrowserLoan } from "/session/loan/client/useBrowserLoan.js";
const loan = useBrowserLoan({ projectSlug: ${JSON.stringify(projectSlug)}, sessionId: ${JSON.stringify(SESSION)} });
globalThis.loan = loan;
const button = document.getElementById("lend");
button.addEventListener("click", () => { globalThis.lending = loan.lend("until-stopped"); });
button.disabled = false;
</script></body></html>`;
}

async function listening(server) {
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return server.address().port;
}

/**
 * The local editor's browser loan: its feature on Fastify with the editor's WebSocket plugin, its routes on JSKIT's
 * HTTP runtime under public's action policy, the session page, and the local access gate with this start's key.
 */
async function startEditor(cleanup, { scratch, targetRoot }) {
  const projectContext = configureStudioProjectContext({
    env: {},
    home: scratch,
    explicitManagedSourceRoot: path.join(scratch, "sessions"),
    explicitSystemRoot: path.join(scratch, "system"),
    explicitTargetRoot: targetRoot,
    runtimeProfile: { local: true, projectCatalogEnabled: false, singleTargetRoot: targetRoot }
  });
  cleanup.push(() => configureStudioProjectContext({ env: process.env }));
  const fastify = Fastify({ logger: false });
  cleanup.push(async () => {
    for (const socket of fastify.websocketServer?.clients || []) socket.terminate();
    await fastify.close();
  });
  await fastify.register(fastifyWebsocket, EDITOR_WEBSOCKET_OPTIONS);
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  const http = createCapabilityHttpRuntime({ fastify, actions });
  const helperGroups = [];
  const outputs = await Vibe64BrowserLoanFeature.setup({
    actionCatalogue: actions,
    editorOrigins: null,
    env: {},
    events: { publish: async () => {}, register: () => {} },
    fastify,
    http,
    lenderPolicy: null,
    logger: silentLogger,
    terminals: { registerBuiltInHelperCommandGroup: (group) => helperGroups.push(group) }
  }, {});
  cleanup.push(() => Vibe64BrowserLoanFeature.shutdown({}, { outputs }));
  await http.start();
  const page = sessionPage(projectContext.selectedProject.slug);
  fastify.get("/session/", (_request, reply) => reply.type("text/html; charset=utf-8").send(page));
  for (const [url, file] of Object.entries(CLIENT_FILES)) {
    fastify.get(url, async (_request, reply) => reply.type("text/javascript; charset=utf-8").send(await readFile(file)));
  }
  for (const [url, text] of Object.entries(CLIENT_TEXTS)) {
    fastify.get(url, (_request, reply) => reply.type("text/javascript; charset=utf-8").send(text));
  }
  const token = randomBytes(32).toString("base64url");
  requireLocalAccessToken(fastify.server, { token });
  await fastify.listen({ port: 0, host: "127.0.0.1" });
  const host = `127.0.0.1:${fastify.server.address().port}`;
  const [browserGroup] = helperGroups;
  assert.equal(browserGroup?.name, "browser", "the feature gives vibe64-helper its browser group");
  return { browserGroup, host, projectSlug: projectContext.selectedProject.slug, token };
}

test("the person lends their real browser to a local editor's session: pair from the page, a page in the Vibe64 group and its screenshot, a site allowed, a password declined, cookies and a blocked site refused, Stop ends it", async (t) => {
  // Undone last first, each step even when another fails: the browser closes before the editor, the editor before
  // its folders go.
  const cleanup = [];
  t.after(async () => {
    const failures = [];
    for (const step of cleanup.reverse()) {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Cleaning up the browser loan test failed.");
  });
  const scratch = await mkdtemp(path.join(os.tmpdir(), "browser-loan-browser-"));
  cleanup.push(() => rm(scratch, { recursive: true, force: true }));
  const targetRoot = path.join(scratch, "shop");
  const sourceRoot = path.join(scratch, "source");
  await Promise.all([targetRoot, sourceRoot].map((folder) => mkdir(folder, { recursive: true })));

  // The sites the AI is sent to: 127.0.0.1 and localhost are two sites of the same server.
  const pages = createServer((request, response) => {
    const page = PAGES[new URL(request.url, "http://pages").pathname];
    response.writeHead(page ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    response.end(page || "Not here.");
  });
  const pagesPort = await listening(pages);
  cleanup.push(() => new Promise((resolve) => {
    pages.close(resolve);
    pages.closeAllConnections();
  }));
  const site = `http://127.0.0.1:${pagesPort}`;
  const blockedSite = `http://localhost:${pagesPort}`;

  const { browserGroup, host, projectSlug, token } = await startEditor(cleanup, { scratch, targetRoot });

  /** One `vibe64-helper browser` call of the session's AI, as the person who lent the browser. */
  async function browser(...args) {
    const out = [];
    const err = [];
    const { exit } = await browserGroup.run(
      { sessionId: SESSION, projectSlug, actor: { username: LENDER }, turnId: "turn-1", args, cwd: sourceRoot, sourceRoot },
      { stdout: (chunk) => out.push(Buffer.from(chunk)), stderr: (chunk) => err.push(Buffer.from(chunk)) }
    );
    return { exit, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") };
  }
  /** Runs a JavaScript expression in a lent tab until it answers true: a just-opened tab may still be loading. */
  async function until(tabId, expression, what) {
    let last;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      last = await browser("eval", String(tabId), expression);
      if (last.exit === 0 && JSON.parse(last.stdout) === true) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail(`${what}: ${JSON.stringify(last)}`);
  }

  // The person's Chromium, the unpacked extension loaded, its ID the one manifest.json's key fixes.
  const context = await chromium.launchPersistentContext(path.join(scratch, "profile"), {
    channel: "chromium",
    headless: true,
    args: [`--disable-extensions-except=${EXTENSION_ROOT}`, `--load-extension=${EXTENSION_ROOT}`]
  });
  cleanup.push(() => context.close());
  context.setDefaultTimeout(15_000);
  const worker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
  assert.equal(new URL(worker.url()).host, EXTENSION_ID, "manifest.json's key gives the extension its development ID");

  // The session page, opened at the address with this start's key, as Vibe64 prints it: the gate answers the cookie
  // every later request and the page's own requests carry. The page reads the loan as it opens: none yet.
  const session = await context.newPage();
  const opened = await session.goto(`http://${host}/session/?vibe64-access=${token}`);
  assert.equal(opened.status(), 200);
  assert.equal(new URL(session.url()).search, "", "the key leaves the address once the cookie holds it");
  const loanView = () => session.evaluate(() => JSON.parse(JSON.stringify({
    status: globalThis.loan.status.value,
    pairing: globalThis.loan.pairing.value,
    actionError: globalThis.loan.actionError.value
  })));
  await session.waitForFunction(() => globalThis.loan?.status.value !== null);
  const before = await loanView();
  assert.equal(before.status.active, false, JSON.stringify(before));
  assert.equal(before.status.canLend, true, "the person at this computer lends from their own editor");
  assert.deepEqual(before.status.durations, [15, 30, 60, "until-stopped"]);

  // Lend until the person stops it, from the page: Lend answers the socket's plain ws: address on this computer, and
  // the page hands the code to the extension, which asks in its own window before it lends the browser.
  const pairPrompt = context.waitForEvent("page", { predicate: (page) => page.url().includes("confirm=pair") });
  await session.getByRole("button", { name: "Lend my browser" }).click();
  const lendQuestion = await pairPrompt;
  // The click started Lend; the extension answers the page at once, before the person does.
  await session.evaluate(() => globalThis.lending);
  const lent = await loanView();
  assert.equal(lent.actionError, "", JSON.stringify(lent));
  assert.equal(lent.pairing.socketUrl, `ws://${host}/api/vibe64/browser-loan/socket`);
  assert.deepEqual(lent.pairing.extensionIds, [EXTENSION_ID]);
  assert.deepEqual([lent.pairing.pending, lent.pairing.paired, lent.pairing.error], [true, false, ""],
    "the extension took the code from the page and asks the person");
  await lendQuestion.locator("#question").filter({ hasText: `Lend this browser to ${host}?` }).waitFor();
  await lendQuestion.getByRole("button", { name: "Allow" }).click();
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${EXTENSION_ID}/popup.html`);
  await popup.locator("#lent-state").filter({ hasText: "Connected · 1 tab shared" }).waitFor();
  await popup.locator("#lent-until").filter({ hasText: "Lent until you stop it" }).waitFor();
  const paired = await browser("status");
  assert.equal(paired.exit, 0, paired.stderr);
  assert.match(paired.stdout, /it is connected\./u);
  await session.evaluate(() => globalThis.loan.load());
  const banner = (await loanView()).status;
  assert.deepEqual([banner.active, banner.connected, banner.endsAt], [true, true, null], JSON.stringify(banner));

  // A page in the Vibe64 group: the site prompt asks first, and the person always allows the site.
  const prompt = context.waitForEvent("page", { predicate: (page) => page.url().includes("/prompt.html") });
  const opening = browser("open", `${site}/page.html`);
  const sitePrompt = await prompt;
  await sitePrompt.locator("#site").filter({ hasText: site }).waitFor();
  await sitePrompt.getByRole("button", { name: "Always allow this site" }).click();
  const shown = await opening;
  assert.equal(shown.exit, 0, shown.stderr);
  const { tabId } = JSON.parse(shown.stdout);
  await until(tabId, "document.readyState === \"complete\" && document.title === \"Lent page\"", "the page loads");
  const tabs = JSON.parse((await browser("tabs")).stdout);
  assert.deepEqual(tabs.find((tab) => tab.tabId === tabId)?.url, `${site}/page.html`);

  const shot = await browser("screenshot", String(tabId), "lent-page.png");
  assert.equal(shot.exit, 0, shot.stderr);
  const png = await readFile(path.join(sourceRoot, "lent-page.png"));
  assert.ok(png.length > 1000, `${png.length} bytes`);
  assert.deepEqual(png.subarray(0, 8), PNG_SIGNATURE);

  /** One command of the AI that asks the person about a password field on the site first, answered with `answer`. */
  async function askedAbout(command, answer) {
    const confirmation = context.waitForEvent("page", { predicate: (page) => page.url().includes("confirm=sensitive-field") });
    const running = command();
    const confirmPage = await confirmation;
    await confirmPage.locator("#question").filter({ hasText: `Type into a password or payment field on ${site}?` }).waitFor();
    await confirmPage.getByRole("button", { name: answer }).click();
    return running;
  }

  // On a page with a password field every script asks, even on the allowed site, a read included; typing asks too.
  // The page's load is watched as the person sees it, since a script that waited for it would ask at every try.
  const passwordUrl = `${site}/password.html`;
  const passwordTabOpens = context.waitForEvent("page", { predicate: (page) => !page.url().startsWith("chrome-extension://") });
  const signInPage = await browser("open", passwordUrl);
  assert.equal(signInPage.exit, 0, signInPage.stderr);
  const passwordTab = JSON.parse(signInPage.stdout).tabId;
  const passwordPage = await passwordTabOpens;
  await passwordPage.waitForURL(passwordUrl);
  await passwordPage.locator("#pw").waitFor();
  // The AI's script focusing the field asks; the person allows it.
  const focused = await askedAbout(() => browser("eval", String(passwordTab), "(() => { const field = document.getElementById(\"pw\"); "
    + "field.focus(); return document.activeElement === field; })()"), "Allow");
  assert.equal(focused.exit, 0, focused.stderr);
  assert.equal(JSON.parse(focused.stdout), true, "the password field takes focus");
  // Typing into it asks; the person declines and nothing is typed.
  const declined = await askedAbout(() => browser("cdp", String(passwordTab), "Input.insertText", JSON.stringify({ text: "hunter2" })), "Decline");
  assert.equal(declined.exit, REFUSED_EXIT, declined.stdout);
  assert.match(declined.stderr, /declined this in the browser/u);
  // The AI's script reading the field asks as well; allowed, it reads an empty field.
  const typed = await askedAbout(() => browser("eval", String(passwordTab), "document.getElementById(\"pw\").value"), "Allow");
  assert.equal(typed.exit, 0, typed.stderr);
  assert.equal(JSON.parse(typed.stdout), "");

  // The cookies are refused by name, and never reach the debugger.
  const cookies = await browser("cdp", String(tabId), "Network.getAllCookies");
  assert.equal(cookies.exit, REFUSED_EXIT, cookies.stdout);
  assert.match(cookies.stderr, /refuses that command.*cookies/u);

  // The person blocks localhost in their settings: the lent browser has the list at once and refuses the site.
  const lists = await session.evaluate(async () => {
    const response = await fetch("/api/vibe64/browser-loan/site-lists", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allow: [], block: ["localhost"], askBeforeNewSites: true })
    });
    return { status: response.status, body: await response.text() };
  });
  assert.equal(lists.status, 200, lists.body);
  const blocked = await browser("open", `${blockedSite}/page.html`);
  assert.equal(blocked.exit, REFUSED_EXIT, blocked.stdout);
  assert.match(blocked.stderr, /blocked for the AI/u);
  assert.equal(JSON.parse((await browser("tabs")).stdout).length, tabs.length + 1, "the blocked site opened no tab");

  // Stop, from the page, ends the loan: the extension lets go, and the next command is refused.
  await session.evaluate(() => globalThis.loan.stop());
  const afterStop = await loanView();
  assert.equal(afterStop.actionError, "", JSON.stringify(afterStop));
  assert.deepEqual([afterStop.status.active, afterStop.status.lastEnd?.reason], [false, "stopped"], JSON.stringify(afterStop));
  const status = await browser("status");
  assert.equal(status.exit, REFUSED_EXIT, status.stdout);
  assert.match(status.stderr, /No browser is lent to this session/u);
  const next = await browser("tabs");
  assert.equal(next.exit, REFUSED_EXIT, next.stdout);
  // The extension lets go once its socket closes: the popup asks it until it says so (the context's 15 s default bounds it).
  await popup.waitForFunction(async () => !(await globalThis.chrome.runtime.sendMessage({ type: "status" })).connected,
    undefined, { polling: 100 });
  const extensionStatus = await popup.evaluate(() => globalThis.chrome.runtime.sendMessage({ type: "status" }));
  assert.deepEqual(extensionStatus, { connected: false, endsAt: null, tabs: 0 }, "the extension let go of the loan");
});
