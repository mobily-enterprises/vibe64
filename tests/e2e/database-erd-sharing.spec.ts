import { denseErdSchema } from "../fixtures/denseErdSchema.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { openMenu } from "./support/settled-ui";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { RealtimeProvider } from "@jskit-ai/realtime/server/RealtimeProvider";
import { createService } from "../../packages/vibe64-database-tools/src/server/service.js";
import { erdPolylinePath } from "../../packages/vibe64-database-tools/src/shared/erdRouting.js";
import { createService as createSourceEditor } from "../../packages/vibe64-source-editor/src/server/service.js";
import { bookingOverview, dataOverviewSchema } from "../fixtures/dataOverviewSchema.js";
import { createDatabaseLayoutChangedPublisher } from "../../packages/vibe64-database-tools/src/server/events.js";
import { saveErdLayout } from "../../packages/vibe64-database-tools/src/server/sessionState.js";
import { mockDirectChatSession } from "./support/base-shell-mocks";
import { assistantStatusServer, relayConversation } from "./support/assistant-status-server";
import { DASHBOARD_PATH, directChatSessionId, directChatSessionPayload } from "./support/base-shell-data";
import { fulfillJson, routeApiEndpoint } from "./support/base-shell/http";
import { touchTarget } from "./support/touch-target";
import { atOtherWidths, expectUsable } from "./support/other-widths";
import { poll } from "./support/poll";

/** One of these tests' widths, 1000 px high, as the other-widths helpers take it. */
function at(width: number) {
  return { name: `${width}px`, width, height: 1000 };
}

// The headers each hop sets for itself, and the body's encoding and length, which fetch has already decoded.
const PROXY_DROPPED_HEADERS = new Set(["connection", "content-encoding", "content-length", "host", "keep-alive", "transfer-encoding", "upgrade"]);

// Real database service, shared artifact operations, event provider and sockets.
// Only the schema/SQL data and unrelated Studio shell are controlled fixtures.
async function sharedDiagramServer(frontend: string, { largeTable = false, schemaOverride = null, savedLayout = null, overviewDefinition = null, provider = "codex" } = {}) {
  const temporaryRoot = await mkdtemp(path.join(tmpdir(), "vibe64-overview-browser-"));
  const sourceRoot = (sessionId: string) => path.join(temporaryRoot, "sessions/active", sessionId, "source");
  for (const id of [directChatSessionId, "2026-09-10_00-00-01"]) await mkdir(sourceRoot(id), { recursive: true });
  const setOverview = async (definition, sessionId = directChatSessionId) => writeFile(path.join(sourceRoot(sessionId), "data-overview.json"), typeof definition === "string" ? definition : JSON.stringify(definition));
  if (overviewDefinition) await setOverview(overviewDefinition);
  const schema = schemaOverride || {
    engine: "postgresql", database: "erd_test", refreshedAt: "2026-09-07T00:00:00Z",
    schemas: [{ name: "public" }], relationships: largeTable ? [{
      id: "orders_jobs", constraintName: "orders_jobs_fk", columns: ["job_id"],
      referencedColumns: ["id"], referencedTable: "public.Jobs", sourceTable: "public.orders"
    }] : [],
    tables: ["customers", "orders", ...(largeTable ? ["Jobs"] : [])].map((name) => ({
      name, schema: "public", qualifiedName: `public.${name}`, kind: "table",
      columns: [
        { name: "id", nativeType: "integer", nullable: false },
        ...(name === "Jobs" ? Array.from({ length: 314 }, (_, index) => ({ name: `field_${index + 1}`, nativeType: "text", nullable: true })) : []),
        ...(largeTable && name === "orders" ? [{ name: "job_id", nativeType: "integer", nullable: false }] : [])
      ],
      keys: [{ name: `${name}_pkey`, columns: ["id"], primary: true }]
    }))
  };
  const artifacts = new Map();
  const store = {
    readSession: async (sessionId: string) => ({ sessionId, projectSlug: "example-target-app", metadata: { agent_identity_provider: provider, source_kind: "session_clone", source_path: sourceRoot(sessionId), source_path_authority: "managed_session_source" } }),
    readArtifact: async (sessionId: string, path: string) => path === "database/schema.json"
      ? JSON.stringify(schema) : artifacts.get(`${sessionId}:${path}`) || "",
    writeJsonArtifact: async (sessionId: string, path: string, value: unknown) => {
      artifacts.set(`${sessionId}:${path}`, JSON.stringify(value));
    }
  };
  await saveErdLayout(store, directChatSessionId, savedLayout || {
    nodes: [
      { table: "public.customers", x: 50, y: largeTable ? 350 : 50 }, { table: "public.orders", x: 450, y: 50 },
      ...(largeTable ? [{ table: "public.Jobs", x: 50, y: 50 }] : [])
    ],
    viewport: { x: 20, y: 20, zoom: 0.7 }
  });
  let service;
  const saves: { actor: string; layout: unknown }[] = [];
  const reads: string[] = [];
  const assistantRequests: unknown[] = [];
  const http = createServer(async (request, response) => {
    try {
      const url = new URL(request.url!, frontend);
      const match = url.pathname.match(/\/database\/sessions\/([^/]+)(.*)$/u);
      if (match) {
        const actor = String(request.headers["x-erd-user"] || "alice");
        const input = { sessionId: match[1], vibe64User: { username: actor, role: "owner" } };
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
        let result;
        if (request.method === "PUT" && match[2] === "/layout") {
          result = await service.saveLayout({ ...input, ...body });
          saves.push({ actor, layout: result.layout });
        } else if (request.method === "PUT" && match[2] === "/overview") {
          result = await service.saveOverview({ ...input, ...body });
        } else if (request.method === "GET" && !match[2]) {
          reads.push(actor);
          result = await service.readState(input);
        } else if (match[2] === "/assistant") {
          assistantRequests.push(body);
          result = { ok: true, answer: `Explanation of ${body.messages.at(-1).table}`, intent: "explain", sql: "", queries: [] };
        } else if (match[2] === "/queries") {
          result = { ok: true, kind: "result-set", columns: [], rows: [], edits: { columns: [], rows: [], sources: [] }, durationMs: 0 };
        } else {
          throw new Error(`Unexpected database request: ${request.method} ${url.pathname}`);
        }
        response.writeHead(result.ok === false ? 400 : 200, { "content-type": "application/json" });
        response.end(JSON.stringify(result));
        return;
      }
      // Whatever the page's mocks leave goes to the app server as the page sent it, its method, headers and body, and
      // comes back as the app server answered it, so a write is never answered as a read.
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const upstream = await fetch(url, {
        method: request.method, redirect: "manual", body: chunks.length ? Buffer.concat(chunks) : undefined,
        headers: Object.entries(request.headers).filter(([name]) => !PROXY_DROPPED_HEADERS.has(name))
          .flatMap(([name, value]) => [value ?? []].flat().map((item) => [name, item] as [string, string]))
      });
      const answer: Record<string, string | string[]> = Object.fromEntries([...upstream.headers].filter(([name]) => !PROXY_DROPPED_HEADERS.has(name)));
      if (upstream.headers.getSetCookie().length) answer["set-cookie"] = upstream.headers.getSetCookie();
      response.writeHead(upstream.status, answer);
      response.end(Buffer.from(await upstream.arrayBuffer()));
    } catch (error) {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: false, error: String(error) }));
    }
  });
  let realtime;
  let sourceEditor;
  const runtime = createCapabilityRuntime({
    inputs: {
      // JSKIT's realtime provider reads where the app runs from runtime.env's APP_ENV and refuses to start without it
      // (appEnvironment, since realtime 0.2.122): the test process's own APP_ENV never reaches it.
      "runtime.config": {}, "runtime.env": { APP_ENV: "test" }, "runtime.fastify": { server: http },
      "runtime.logger": { debug() {}, warn() {}, info() {}, error() {} }
    },
    providers: [EventProvider, RealtimeProvider, defineProvider({
      id: "test.database", requires: { events: "runtime.events", realtime: "runtime.realtime" },
      setup(values) {
        realtime = values.realtime;
        const project = {
            createSessionStore: async () => store,
            createRuntime: async () => ({ getSession: store.readSession, getSessionWithoutSource: store.readSession, store: { runSessionExclusive: async (_id, _lock, operation) => ({ acquired: true, value: await operation() }) } }),
            createRuntimeWithoutSource() { return this.createRuntime(); },
            localDatabaseServers: async () => ({ managed: true, databases: [] }),
            sessionDatabaseEnvironment: async () => ({ databaseToolEnvironment: {
              contract: "vibe64.database-tool-environment.v1", kind: schema.engine,
              read: { host: "127.0.0.1", port: 5432, database: schema.database, username: "reader" },
              write: { host: "127.0.0.1", port: 5432, database: schema.database, username: "writer" }
            } })
          };
        sourceEditor = createSourceEditor({ project, temporaryRoot });
        service = createService({
          project,
          sourceEditor,
          publishLayoutChanged: createDatabaseLayoutChangedPublisher(values.events),
          // The copilot is available; its questions are answered by this server's /assistant route.
          terminals: { resolveAssistantPurpose: async () => ({ available: true }) },
          withKnex: () => { throw new Error("Layout synchronization must not execute SQL"); }
        });
        return {};
      }
    })]
  });
  await runtime.start();
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}`, saves, reads, assistantRequests,
    readErd: () => service.readErd({ sessionId: directChatSessionId }),
    moveErd: (changes) => service.moveErdTables({ sessionId: directChatSessionId, changes }),
    clients: () => realtime.diagnostics().connectedClients,
    setOverview,
    readOverview: () => service.readOverview({ sessionId: directChatSessionId }),
    readOverviewFile: () => readFile(path.join(sourceRoot(directChatSessionId), "data-overview.json"), "utf8"),
    schema,
    close: async () => { await runtime.shutdown(); await sourceEditor.close(); await rm(temporaryRoot, { force: true, recursive: true }); }
  };
}

async function openDiagram(page: Page, url: string, { waitForReady = true, view = "ERD", sessionId = directChatSessionId, provider = "codex" } = {}) {
  await mockDirectChatSession(page);
  const sourcePath = `/workspace/managed/example-target-app/sessions/active/${sessionId}/source`;
  const session = { ...directChatSessionPayload, sessionId, sourcePath, agentSession: { ...directChatSessionPayload.agentSession, providerId: provider }, metadata: {
    agent_identity_provider: provider,
    source_kind: "session_clone", source_path: sourcePath,
    source_path_authority: "managed_session_source"
  } };
  await routeApiEndpoint(page, `/vibe64/sessions/${sessionId}`, (route) => fulfillJson(route, session));
  await routeApiEndpoint(page, "/vibe64/sessions", (route) => fulfillJson(route, { ok: true, sessions: [session] }));
  await routeApiEndpoint(page, "/vibe64/sessions/current", (route) => fulfillJson(route, { ok: true, sessionId }));
  await routeApiEndpoint(page, `/vibe64/sessions/${sessionId}/agent-session`, (route) => fulfillJson(route, { ok: true, ...session.agentSession }));
  await routeApiEndpoint(page, `/vibe64/sessions/${sessionId}/conversation-log`, (route) => fulfillJson(route, { ok: true, sessionId, conversationLog: [], pagination: { count: 0, hasMoreBefore: false, limit: 20, totalTurnCount: 0 } }));
  await routeApiEndpoint(page, `/vibe64/sessions/${sessionId}/work`, (route) => fulfillJson(route, { ok: true, sessionId, work: { active: false } }));
  await routeApiEndpoint(page, `/vibe64/sessions/${sessionId}/updates/check`, (route) => fulfillJson(route, { ok: true, sessionId, available: false }));
  await routeApiEndpoint(page, `/vibe64/sessions/${sessionId}/assistant-access`, (route) => fulfillJson(route, { ok: true, available: true, canUse: true, canRequestMessage: false, ownerOnly: false, purposes: { fix: { available: true } } }));
  await routeApiEndpoint(page, `/vibe64/sessions/${sessionId}/source-editor/stars`, (route) => fulfillJson(route, { ok: true, files: [] }));
  await routeApiEndpoint(page, `/vibe64/sessions/${sessionId}/message-suggestions`, (route) => fulfillJson(route, { ok: true, suggestions: [] }));
  await routeApiEndpoint(page, `/vibe64/sessions/${sessionId}/renewal`, (route) => fulfillJson(route, { ok: true, renewal: null }));
  await routeApiEndpoint(page, "/vibe64/settings", (route) => fulfillJson(route, { ok: true, promptHints: { enabled: false, canEdit: true } }));
  await showDiagram(page, url, { waitForReady, view, sessionId });
}

/** Opens the session's Database at the page's width, as a person arriving there does, in the view asked for. */
async function showDiagram(page: Page, url: string, { waitForReady = true, view = "ERD", sessionId = directChatSessionId } = {}) {
  // The session query opens that session's Database directly.
  await page.goto(`${url}${DASHBOARD_PATH}/database?sessionId=${sessionId}`);
  if (view) await page.getByRole("button", { name: view, exact: true }).click({ timeout: 15_000 });
  if (view === "Overview") {
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    await fitOverview(page);
  }
  if (!waitForReady) return;
  await expect(page.locator('.vue-flow__node[data-id="public.customers"]')).toBeVisible();
  await expect(page.getByText("Arranging tables…", { exact: true })).toHaveCount(0);
}

/** Fits the Data overview's map to the page's width, as opening it does. */
async function fitOverview(page: Page) {
  await page.getByRole("button", { name: "Fit", exact: true }).click();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(resolve)))));
}

// The overview's AI task runs on the real AI task service and conversation owner over Socket.IO; it records
// the creates and turns it receives, and its check reads this server's real overview.
async function aiTaskOwner(page: Page, server: { readOverview: () => Promise<unknown> }, provider = "codex") {
  const owner = await assistantStatusServer({ temporaryEngineId: provider, session: directChatSessionPayload });
  owner.aiTasks.overview = () => server.readOverview();
  await relayConversation(page, owner);
  return owner;
}

async function overviewAction(page: Page, name: string) {
  const options = page.getByRole("button", { name: "Overview options", exact: true });
  const panel = page.locator(".database-overview__options");
  if (!await panel.isVisible()) await options.click();
  await panel.getByRole("button", { name, exact: true }).click();
  if (!await page.getByRole("dialog").isVisible()) {
    if (await options.getAttribute("aria-expanded") === "true") await options.click();
    await expect(panel).toBeHidden();
  }
}

async function diagramAction(page: Page, name: string) {
  const options = page.getByRole("button", { name: "Diagram options", exact: true });
  const panel = page.locator(".database-erd__options");
  if (await options.getAttribute("aria-expanded") !== "true") {
    await expect(panel).toBeHidden();
    await options.click();
  }
  await panel.getByRole("button", { name, exact: true }).click();
  if (!await page.getByRole("dialog").isVisible()) {
    if (await options.getAttribute("aria-expanded") === "true") await options.click();
    await expect(panel).toBeHidden();
  }
}

async function dragTable(page: Page, name: string, dx: number, dy: number) {
  const card = page.locator(`.vue-flow__node[data-id="public.${name}"]`);
  const box = (await card.boundingBox())!;
  await page.mouse.move(box.x + 80, box.y + 18);
  await page.mouse.down();
  await page.mouse.move(box.x + 80 + dx, box.y + 18 + dy, { steps: 8 });
  await page.mouse.up();
}

async function waitForDiagramViewport(page: Page) {
  await page.locator(".database-erd .vue-flow__transformationpane").evaluate(element => new Promise<void>(resolve => {
    let previous = "";
    let stableFrames = 0;
    const sample = () => {
      const current = element.getAttribute("style") || "";
      stableFrames = current === previous ? stableFrames + 1 : 0;
      previous = current;
      if (stableFrames === 3) resolve(); else requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }));
}

async function controlRoutingWorker(page: Page, kind = "routes") {
  await page.addInitScript((kind) => {
    const NativeWorker = window.Worker;
    const queued: (() => void)[] = [];
    const control = { held: false, pending: () => queued.length, release: () => queued.shift()?.() };
    (window as any).erdRoutingControl = control;
    window.Worker = class extends NativeWorker {
      postMessage(message: any, ...args: any[]) {
        if (message?.kind === kind && control.held) {
          queued.push(() => super.postMessage(message, ...args));
        } else {
          super.postMessage(message, ...args);
        }
      }
    };
  }, kind);
  return {
    hold: () => page.evaluate(() => { (window as any).erdRoutingControl.held = true; }),
    pending: () => page.evaluate(() => (window as any).erdRoutingControl.pending()),
    release: () => page.evaluate(() => (window as any).erdRoutingControl.release())
  };
}

for (const width of [390, 1600]) {
  test(`@data-overview multi-hop expansion, relationship inspection and collapse at ${width}px`, async ({ browser, baseURL }, testInfo) => {
    const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: bookingOverview() });
    const context = await browser.newContext({ viewport: { width, height: 1000 } });
    try {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
      await expect(page.getByText("7 / 8 tables classified")).toBeVisible();
      await expect(page.getByText("Arranging actors…")).toHaveCount(0);
      await expect(page.locator(".database-overview .vue-flow__node")).toHaveCount(4);
      const map = page.locator(".database-overview__map");
      const camera = map.locator(".vue-flow__transformationpane");
      const before = await camera.getAttribute("style");
      await page.getByRole("button", { name: "Explore Bookings", exact: true }).click();
      const details = page.getByRole("region", { name: "ERD for Bookings" });
      await expect(details.locator(".vue-flow__node-table")).toHaveCount(4);
      await expect(details.getByText("Arranging tables…", { exact: true })).toHaveCount(0);
      await expect(map).toHaveCSS("opacity", "0.12");
      await expect(details.locator(".database-erd__canvas")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(camera).toHaveAttribute("style", before!);
      await expect(details.locator('.vue-flow__node[data-id="public.addresses"]')).toHaveCount(0);
      const tables = details.getByRole("complementary", { name: "Actor tables and fields" });
      await tables.getByRole("button", { name: "checklists table", exact: false }).click();
      await expect(tables.locator(".database-workspace__table-detail")).toContainText("notes");
      await tables.locator(".database-workspace__table-detail").getByRole("button", { name: "notes text", exact: true }).click();
      await expect(details.locator('[data-id="public.checklists"]')).toContainText("notes");
      await page.screenshot({ path: testInfo.outputPath(`overview-expanded-${width}.png`) });
      await page.getByRole("button", { name: "Data overview", exact: true }).click();
      await expect(details).toHaveCount(0);
      await expect(camera).toHaveAttribute("style", before!);
      await expect(map).toHaveCSS("opacity", "1");
      await expect(page.locator(".database-overview .vue-flow__node-actor")).toHaveCount(4);
      await page.getByRole("button", { name: "Explore Other tables", exact: true }).click();
      await expect(page.locator('.database-overview [data-id="public.audit_log"]')).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(page.locator(".database-overview__detail")).toHaveCount(0);
      await page.screenshot({ path: testInfo.outputPath(`overview-collapsed-${width}.png`) });
      expect(errors).toEqual([]);
    } finally { await context.close(); await server.close(); }
  });
}

test("@data-overview smaller booking boundaries expose the actual invoice-group relation", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: bookingOverview({ split: true }) });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    const relationship = page.locator(".database-overview .vue-flow__edge").filter({ has: page.locator('path.vue-flow__edge-interaction') });
    await expect(relationship).toHaveCount(5);
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    // Stable graph order follows the real schema: invoice_groups -> checklists is the fourth boundary.
    await relationship.nth(3).locator(".vue-flow__edge-textbg").click({ timeout: 5000 });
    await expect(page.getByRole("complementary", { name: "Overview details" }).getByText("public.invoice_groups (1) → public.checklists (0..N)")).toBeVisible();
    await expect(page.getByRole("complementary", { name: "Overview details" })).toContainText("On delete: CASCADE · On update: NO ACTION");
    await page.getByRole("button", { name: "Close overview details" }).click();
    await page.getByRole("button", { name: "Explore Bookings", exact: true }).click();
    await expect(page.locator('.database-overview .vue-flow__node[data-id="public.invoice_groups"]')).toBeVisible();
    await expect(page.locator('.database-overview .vue-flow__node[data-id="public.checklists"]')).toHaveCount(0);
  } finally { await context.close(); await server.close(); }
});

test("@data-overview edits persist in real source, reject stale forms and leave another session untouched", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: bookingOverview() });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const first = await context.newPage();
    const second = await context.newPage();
    await openDiagram(first, server.url, { view: "Overview", waitForReady: false });
    await openDiagram(second, server.url, { view: "Overview", waitForReady: false });
    for (const page of [first, second]) await overviewAction(page, "Edit actors");
    await first.getByRole("textbox", { name: "Name", exact: true }).fill("People");
    await first.getByRole("button", { name: "Save actors", exact: true }).click();
    await expect(first.getByRole("dialog")).toHaveCount(0);
    expect(JSON.parse(await server.readOverviewFile()).actors[0].name).toBe("People");
    await second.getByRole("textbox", { name: "Name", exact: true }).fill("Stale change");
    await second.getByRole("button", { name: "Save actors", exact: true }).click();
    await expect(second.getByRole("dialog").locator("p[role=alert]")).toContainText("changed");
    await expect(second.getByRole("textbox", { name: "Name", exact: true })).toHaveValue("Stale change");
    expect(JSON.parse(await server.readOverviewFile()).actors[0].name).toBe("People");
    await second.getByRole("button", { name: "Cancel", exact: true }).click();
    await first.reload();
    await first.getByRole("button", { name: "Overview", exact: true }).click();
    await expect(first.getByRole("button", { name: "Explore People", exact: true })).toBeVisible();
    await openDiagram(second, server.url, { view: "Overview", waitForReady: false, sessionId: "2026-09-10_00-00-01" });
    await expect(second.getByText("0 / 8 tables classified")).toBeVisible();
    await expect(second.getByRole("button", { name: "Explore People", exact: true })).toHaveCount(0);
  } finally { await context.close(); await server.close(); }
});

test("@data-overview schema drift and malformed source preserve complete table access", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: bookingOverview() });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    server.schema.tables = server.schema.tables.filter((table) => table.name !== "invoice_groups");
    server.schema.refreshedAt = new Date().toISOString();
    await overviewAction(page, "Reload overview");
    await expect(page.getByRole("alert").filter({ hasText: "Missing from" })).toContainText("public.invoice_groups");
    await server.setOverview("invalid JSON");
    await overviewAction(page, "Reload overview");
    await expect(page.getByRole("alert").filter({ hasText: "Repair data-overview.json" })).toBeVisible();
    await expect(page.getByText("0 / 7 tables classified")).toBeVisible();
    await page.getByRole("button", { name: "Explore Other tables", exact: true }).click();
    await expect(page.locator(".database-overview .vue-flow__node-table")).toHaveCount(7);
  } finally { await context.close(); await server.close(); }
});

test("@data-overview 130-table schema stays collapsed and typing remains responsive during expansion", async ({ browser, baseURL }) => {
  const schema = denseErdSchema();
  const definition = { version: 1, actors: Array.from({ length: 13 }, (_, index) => ({ name: `Actor ${index}`, table: `public.table_${index * 10}`, description: "Supporting tables", tables: schema.tables.slice(index * 10, index * 10 + 10).map((table) => table.qualifiedName) })) };
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: schema, overviewDefinition: definition });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    await expect(page.locator(".database-overview .vue-flow__node")).toHaveCount(13);
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    for (let index = 0; index < 3; index += 1) {
      await page.getByRole("button", { name: `Explore Actor ${index}`, exact: true }).click();
      await expect(page.locator(".database-overview .vue-flow__node-table")).toHaveCount(10);
      const search = page.getByLabel("Message AI assistant");
      await search.fill(`typing ${index}`, { timeout: 2000 });
      await expect(search).toHaveValue(`typing ${index}`);
      await page.getByRole("button", { name: "Data overview", exact: true }).click();
      await expect(page.locator(".database-overview .vue-flow__node-table")).toHaveCount(0);
    }
    expect(server.saves).toHaveLength(0);
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally { await context.close(); await server.close(); }
});

test("@data-overview a stale expansion cannot replace a newer collapse", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: bookingOverview() });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const worker = await controlRoutingWorker(page, "routes");
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    await worker.hold();
    await page.getByRole("button", { name: "Explore Bookings", exact: true }).click();
    await poll(worker.pending).toBe(1);
    await page.getByRole("button", { name: "Data overview", exact: true }).click();
    await worker.release();
    await expect(page.locator(".database-overview .vue-flow__node-table")).toHaveCount(0);
    await expect(page.locator(".database-overview .vue-flow__node-actor")).toHaveCount(4);
    expect(errors).toEqual([]);
  } finally { await context.close(); await server.close(); }
});

test("@data-overview unchanged refresh preserves zoom without another worker request", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: bookingOverview() });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    const worker = await controlRoutingWorker(page, "overview");
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    const viewport = page.locator(".database-overview .vue-flow__transformationpane");
    const initial = await viewport.getAttribute("style");
    await overviewAction(page, "Zoom in");
    await expect(viewport).not.toHaveAttribute("style", initial!);
    const zoomed = await viewport.getAttribute("style");
    await worker.hold();
    const reloaded = page.waitForResponse((response) => response.url().endsWith(`/database/sessions/${directChatSessionId}`));
    await overviewAction(page, "Reload overview");
    await reloaded;
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await worker.pending()).toBe(0);
    await expect(viewport).toHaveAttribute("style", zoomed!);
  } finally { await context.close(); await server.close(); }
});

test("@data-overview manual creation includes its main table and removal returns it to Other tables", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema() });
  const context = await browser.newContext({ viewport: { width: 390, height: 1000 } });
  try {
    const page = await context.newPage();
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    await overviewAction(page, "Edit actors");
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Add actor", exact: true }).click();
    await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("Bookings");
    await dialog.getByRole("combobox", { name: "Main table", exact: true }).fill("public.bookings");
    await openMenu(page).getByRole("option", { name: "public.bookings", exact: true }).click();
    await dialog.getByRole("textbox", { name: "What this actor contains", exact: true }).fill("Booking information");
    await dialog.getByRole("button", { name: "Save actors", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("1 / 8 tables classified")).toBeVisible();
    expect(JSON.parse(await server.readOverviewFile()).actors[0].tables).toEqual(["public.bookings"]);
    await overviewAction(page, "Edit actors");
    await dialog.getByRole("button", { name: "Remove actor", exact: true }).click();
    await dialog.getByRole("button", { name: "Save actors", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("0 / 8 tables classified")).toBeVisible();
    expect(JSON.parse(await server.readOverviewFile()).actors).toEqual([]);
  } finally { await context.close(); await server.close(); }
});

for (const width of [390, 1600]) {
  test(`@data-overview promote an internal table and merge it back at ${width}px`, async ({ browser, baseURL }) => {
    const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: { ...bookingOverview(), rings: [["public.contacts", "public.bookings"], ["public.dogs"]] } });
    const context = await browser.newContext({ viewport: { width, height: 1000 } });
    try {
      const page = await context.newPage();
      await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
      await page.locator('[data-id="actor:public.bookings"] strong').click();
      const details = page.locator(".database-overview__detail");
      await expect(details.locator(".vue-flow__node-table")).toHaveCount(4);
      await expect(details.getByText("Arranging tables…", { exact: true })).toHaveCount(0);
      await details.getByRole("complementary", { name: "Actor tables and fields" }).getByRole("button", { name: "invoice_groups table", exact: false }).click();
      await diagramAction(page, "Make main actor");
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("textbox", { name: "Name", exact: true }).fill("Invoice groups");
      await dialog.getByRole("button", { name: "Save actors", exact: true }).click();
      await expect(dialog).toHaveCount(0);
      let saved = JSON.parse(await server.readOverviewFile());
      expect(saved.actors.find((actor) => actor.table === "public.invoice_groups").tables).toEqual(["public.invoice_groups"]);
      expect(saved.actors.find((actor) => actor.table === "public.bookings").tables).not.toContain("public.invoice_groups");
      await expect(page.getByText("Arranging actors…")).toHaveCount(0);
      await page.getByRole("button", { name: "Data overview", exact: true }).click();
      await page.getByRole("button", { name: "Fit", exact: true }).click();
      await page.locator('[data-id="actor:public.invoice_groups"] strong').click();
      await diagramAction(page, "Edit or merge actor");
      await dialog.getByRole("combobox", { name: "Merge into another actor", exact: true }).locator("..").click();
      await openMenu(page).getByRole("option", { name: "Bookings", exact: true }).click();
      await dialog.getByRole("button", { name: "Merge actor and its tables", exact: true }).click();
      await dialog.getByRole("button", { name: "Save actors", exact: true }).click();
      await expect(dialog).toHaveCount(0);
      saved = JSON.parse(await server.readOverviewFile());
      expect(saved.actors.some((actor) => actor.table === "public.invoice_groups")).toBe(false);
      expect(saved.actors.find((actor) => actor.table === "public.bookings").tables).toContain("public.invoice_groups");
      expect(saved.rings.flat().sort()).toEqual(saved.actors.map((actor) => actor.table).sort());
      expect(new Set(saved.reviewedTables).size).toBe(7);
      expect(new Set(saved.actors.flatMap((actor) => actor.tables)).size).toBe(7);
      await expect(page.getByText("7 / 8 tables classified")).toBeVisible();
    } finally { await context.close(); await server.close(); }
  });
}

test("@data-overview generation levels and new-only scope preserve reviewed Other tables", async ({ browser, baseURL }) => {
  const schema = dataOverviewSchema();
  const definition = { ...bookingOverview(), abstraction: "high", reviewedTables: schema.tables.map((table) => table.qualifiedName) };
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: schema, overviewDefinition: definition });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  let owner: Awaited<ReturnType<typeof aiTaskOwner>> | null = null;
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(7000);
    owner = await aiTaskOwner(page, server);
    const turns = owner.temporary!.captured.temporaryTurns;
    // The AI is still working when the request is read.
    owner.temporary!.captured.nativeTurn = () => ({ status: "inProgress" });
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    await page.getByRole("button", { name: "Overview options", exact: true }).click();
    await expect(page.getByText("Not yet reviewed: 0", { exact: true })).toBeVisible();
    await overviewAction(page, "Review with AI");
    let dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("radio", { name: "Process new tables only (0)", exact: true })).toBeDisabled();
    await expect(dialog.getByRole("combobox", { name: "Abstraction", exact: true })).toHaveValue("Very abstract");
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toBeHidden();
    schema.tables.push({ ...schema.tables[0], name: "new_table", qualifiedName: "public.new_table" });
    schema.refreshedAt = "2026-09-11T00:00:00Z";
    await overviewAction(page, "Reload overview");
    await page.getByRole("button", { name: "Overview options", exact: true }).click();
    await expect(page.getByText("Not yet reviewed: 1", { exact: true })).toBeVisible();
    await overviewAction(page, "Review with AI");
    dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("radio", { name: "Process new tables only (1)", exact: true })).toBeChecked();
    await dialog.getByRole("combobox", { name: "Abstraction", exact: true }).locator("..").click();
    for (const label of ["Not abstract", "Balanced", "Very abstract"]) await expect(openMenu(page).getByRole("option", { name: label, exact: true })).toBeVisible();
    await openMenu(page).getByRole("option", { name: "Not abstract", exact: true }).click();
    await dialog.getByRole("button", { name: "Generate overview", exact: true }).click();
    await expect(page.locator("[data-vibe64-ai-task]")).toHaveAttribute("data-vibe64-ai-task-phase", "working");
    await poll(() => turns.length).toBe(1);
    expect(turns[0].message).toContain("Process only coverage.unreviewed");
    expect(turns[0].message).toContain("Preserve existing actors, names, descriptions, memberships and manual choices");
    expect(turns[0].message).toContain("Not abstract (none)");
    expect(turns[0].message).toContain("including those deliberately left under Other tables");
    expect(JSON.parse(await server.readOverviewFile())).toEqual(definition);
  } finally { await context.close(); await server.close(); await owner?.close(); }
});

for (const provider of ["codex", "opencode"]) {
  test(`@data-overview ${provider} receives the same source-write authoring task`, async ({ browser, baseURL }) => {
    const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), provider });
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    let owner: Awaited<ReturnType<typeof aiTaskOwner>> | null = null;
    try {
      const page = await context.newPage();
      owner = await aiTaskOwner(page, server, provider);
      const { temporaryCreates: created, temporaryTurns: turns } = owner.temporary!.captured;
      // The task writes the overview source, reviewing every table, then reports completion.
      const reviewedTables = dataOverviewSchema().tables.map((table) => table.qualifiedName);
      owner.temporary!.captured.beforeNativeTurn = async () => { await server.setOverview({ ...bookingOverview(), reviewedTables }); };
      owner.temporary!.captured.outcome = () => "complete";
      await openDiagram(page, server.url, { view: "Overview", waitForReady: false, provider });
      await page.getByRole("button", { name: "Create with AI", exact: true }).click();
      await page.getByRole("button", { name: "Generate overview", exact: true }).click();
      await poll(() => created.length).toBe(1);
      await poll(() => turns.length).toBe(1);
      expect(created[0]).not.toHaveProperty("policy");
      expect(turns[0]).not.toHaveProperty("policy");
      expect(turns[0].message).toContain("vibe64-helper database overview --json");
      expect(turns[0].message).toContain("data-overview.json");
      expect(turns[0].message).toContain("several relationships away");
      expect(turns[0].message).toContain("do not change database records");
      // Vibe64 reads the overview back itself; Done reloads Overview without a click.
      const task = page.locator("[data-vibe64-ai-task]");
      await expect(task).toHaveAttribute("data-vibe64-ai-task-phase", "done");
      await expect(task.getByText("The data overview is valid.")).toBeVisible();
      await task.locator("[data-vibe64-ai-task-close]").click();
      await expect(task).toHaveCount(0);
      await expect(page.getByText("7 / 8 tables classified")).toBeVisible();
      await page.getByRole("button", { name: "Overview options", exact: true }).click();
      await expect(page.getByRole("button", { name: "Review with AI", exact: true })).toBeEnabled();
    } finally { await context.close(); await server.close(); await owner?.close(); }
  });
}

/**
 * A large schema and its authored overview: the dense 130-table fixture grouped as a real project's overview was, its
 * largest actor 64 tables, six more of 10 and the last 6 tables left under Other tables. Only the fixture is read, so
 * a run's result never depends on the shell it runs in.
 */
async function largeOverview() {
  const schema = denseErdSchema();
  const names = schema.tables.map((table) => table.qualifiedName);
  const groups = [names.slice(0, 64), ...Array.from({ length: 6 }, (_, index) => names.slice(64 + index * 10, 74 + index * 10))];
  return {
    schema,
    definition: { version: 1, actors: groups.map((tables, index) => ({ name: `Actor ${index}`, table: tables[0], description: "Supporting tables", tables })) }
  };
}

test("@data-overview a large schema and its authored grouping remain completely explorable", async ({ browser, baseURL }, testInfo) => {
  // Visit every actor: the fixture's seven and Other tables.
  // Measured 31.6 s in an 8-worker run on a test machine (24 Dec 2026): it opens every one of the fixture's eight actors.
  test.setTimeout(300_000);
  const { schema, definition } = await largeOverview();
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: schema, overviewDefinition: definition });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    await expect(page.locator(".database-overview [role=alert]")).toHaveCount(0);
    const assigned = new Set(definition.actors.flatMap((actor) => actor.tables));
    const hasOthers = schema.tables.some((table) => !assigned.has(table.qualifiedName));
    await expect(page.locator(".database-overview .vue-flow__node-actor")).toHaveCount(definition.actors.length + Number(hasOthers));
    await page.screenshot({ path: testInfo.outputPath("local-database-overview.png") });
    const map = page.locator(".database-overview__map");
    const camera = map.locator(".vue-flow__transformationpane");
    const viewport = await camera.getAttribute("style");
    const rendered = [];
    const actors = [...definition.actors];
    if (hasOthers) actors.push({ name: "Other tables", tables: schema.tables.filter(table => !assigned.has(table.qualifiedName)).map(table => table.qualifiedName) });
    for (const actor of actors) {
      const started = Date.now();
      await page.getByRole("button", { name: `Explore ${actor.name}`, exact: true }).click();
      const details = page.locator(".database-overview__detail");
      await expect(details.locator(".vue-flow__node-table")).toHaveCount(actor.tables.length);
      await expect(details.getByText("Arranging tables…", { exact: true })).toHaveCount(0);
      const ids = await details.locator(".vue-flow__node-table").evaluateAll(elements => elements.map(element => element.getAttribute("data-id")).sort());
      expect(ids).toEqual([...actor.tables].sort());
      rendered.push(...ids);
      await expect(camera).toHaveAttribute("style", viewport!);
      if (actor === actors[0]) await page.screenshot({ path: testInfo.outputPath("local-database-actor-erd.png") });
      await testInfo.attach(`actor-${actor.name}-timing`, { body: JSON.stringify({ tables: ids.length, milliseconds: Date.now() - started }), contentType: "application/json" });
      await page.getByRole("button", { name: "Data overview", exact: true }).click();
    }
    expect(rendered.sort()).toEqual(schema.tables.map(table => table.qualifiedName).sort());
    expect(server.saves).toHaveLength(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Show project", exact: true }).click();
    await page.getByRole("button", { name: "Fit", exact: true }).click();
    await expect(page.getByRole("button", { name: "Overview options", exact: true })).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath("local-database-mobile.png") });
    expect(errors).toEqual([]);
  } finally { await context.close(); await server.close(); }
});

// Hovering connections and zooming, the inputs a person makes most on a large diagram, each draw again only the cards
// and connections they change: a hover emphasizes one relationship's connections and the tables they join, and a zoom
// moves only the camera. Each input is read in the cards and connections Vue draws again, which a host's load cannot
// move: an input that replaces every table and connection, as a hover did before 9957a962d, draws all of them again. A
// coarse bound on each input's longest main-thread task also catches script work that draws nothing. They read
// largeOverview's schema: the dense fixture.
for (const view of ["Overview", "ERD"] as const) {
  for (const interaction of ["crossing relationships", "zooming"]) test(`@erd-performance ${view} draws again only what ${interaction} changes in a large schema`, async ({ browser, baseURL }, testInfo) => {
    // Measured 32.6 to 55.6 s in an 8-worker run on a test machine (24 Dec 2026): a 130-table schema loaded in a fresh
    // server, then each interaction repeated and traced.
    test.setTimeout(180_000);
    const { schema, definition } = await largeOverview();
    const actor = [...definition.actors].sort((a, b) => b.tables.length - a.tables.length)[0];
    const server = await sharedDiagramServer(baseURL!, { schemaOverride: schema, overviewDefinition: definition });
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    let tracing = false;
    try {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      // Every card and connection Vue draws, when it first draws it and each time again, through a mixin the app takes
      // as it mounts, before the diagram's first card.
      await page.addInitScript(() => {
        const drawn: string[] = [];
        (window as any).erdDrawn = drawn;
        const kinds: Record<string, string> = { DatabaseErdNode: "card", DatabaseErdEdge: "connection" };
        function record(this: any) { if (kinds[this.$.type.__name]) drawn.push(`${kinds[this.$.type.__name]} ${this.id}`); }
        Object.defineProperty(Element.prototype, "__vue_app__", {
          configurable: true,
          set(app) {
            Object.defineProperty(this, "__vue_app__", { configurable: true, writable: true, value: app });
            app.mixin({ mounted: record, updated: record });
          }
        });
      });
      await openDiagram(page, server.url, { view, waitForReady: false });
      if (view === "Overview") await page.getByRole("button", { name: `Explore ${actor.name}`, exact: true }).click();
      const diagram = page.locator(".database-erd");
      try {
        await expect(diagram.locator(".database-erd-node")).toHaveCount(view === "Overview" ? actor.tables.length : schema.tables.length, { timeout: 30_000 });
      } catch (error) {
        console.error("ERD load diagnostic", await diagram.innerText().catch(() => "No diagram mounted"), errors);
        await page.screenshot({ path: testInfo.outputPath("load-failure.png") });
        throw error;
      }
      await expect(diagram.getByText("Arranging tables…", { exact: true })).toHaveCount(0, { timeout: 60_000 });
      await page.getByRole("button", { name: "Fit", exact: true }).click();
      await waitForDiagramViewport(page);
      // The diagram drew each card and connection it shows, so the count below sees them.
      const shown = await page.evaluate(() => ({
        drawn: new Set((window as any).erdDrawn).size,
        cards: document.querySelectorAll(".database-erd .vue-flow__node-table").length,
        connections: document.querySelectorAll(".database-erd .vue-flow__edge").length
      }));
      expect(shown.drawn, "cards and connections the diagram drew").toBe(shown.cards + shown.connections);
      const profiler = await context.newCDPSession(page);
      await profiler.send("Profiler.enable");
      await profiler.send("Profiler.start");
      // Chrome's trace records every task the page's main thread runs with the CPU time it took. Each input is marked
      // from just before it until two frames after it, when it has been drawn.
      await browser.startTracing(page, { categories: ["-*", "toplevel", "blink.user_timing"] });
      tracing = true;
      // The cards and connections an input draws again, and its wall-clock latency, in that same window.
      const latencies: number[] = [];
      const drawnAgainByInput: string[][] = [];
      const drawnAgainBy = async (input: () => Promise<void>) => {
        const start = await page.evaluate(() => { (window as any).erdDrawn.length = 0; performance.mark("erd-input"); return performance.now(); });
        await input();
        const { end, drawnAgain } = await page.evaluate(() => new Promise<{ end: number, drawnAgain: string[] }>(resolve =>
          requestAnimationFrame(() => requestAnimationFrame(() => {
            performance.mark("erd-input-drawn");
            resolve({ end: performance.now(), drawnAgain: [...new Set<string>((window as any).erdDrawn)].sort() });
          }))));
        latencies.push(end - start);
        drawnAgainByInput.push(drawnAgain);
        return drawnAgain;
      };
      // The cards a hover highlights and the connections it emphasizes, which show their cardinality.
      const emphasized = () => page.evaluate(() => [
        ...[...document.querySelectorAll(".database-erd .vue-flow__node:has(.database-erd-node--selected)")].map(node => `card ${node.getAttribute("data-id")}`),
        ...[...document.querySelectorAll(".database-erd .vue-flow__edge:has(.vue-flow__edge-text)")].map(edge => `connection ${edge.getAttribute("data-id")}`)
      ]);
      if (interaction === "crossing relationships") {
        // Up to 12 connections are crossed, each where the pointer reaches it rather than a card or another
        // connection: an actor drawing fewer is crossed at every one, and one drawing none fails.
        const crossings = await diagram.locator(".vue-flow__edge-interaction").evaluateAll((paths: SVGPathElement[]) => {
          const points = [];
          for (const path of paths) {
            for (const fraction of [.3, .5, .7]) {
              const point = path.getPointAtLength(path.getTotalLength() * fraction);
              const screen = new DOMPoint(point.x, point.y).matrixTransform(path.getScreenCTM()!);
              if (document.elementFromPoint(screen.x, screen.y)?.closest(".vue-flow__edge") === path.closest(".vue-flow__edge")) {
                points.push({ x: screen.x, y: screen.y });
                break;
              }
            }
            if (points.length === 12) break;
          }
          return { drawn: paths.length, points };
        });
        expect(crossings.drawn, "connections the explored diagram draws").toBeGreaterThan(0);
        expect(crossings.points).toHaveLength(Math.min(12, crossings.drawn));
        // A hover draws again what it emphasizes or releases, and nothing that is emphasized neither before nor after it.
        for (const [index, point] of crossings.points.entries()) {
          const before = await emphasized();
          const drawnAgain = await drawnAgainBy(() => page.mouse.move(point.x, point.y));
          await expect(diagram.locator(".vue-flow__edge-text")).not.toHaveCount(0);
          const after = await emphasized();
          const changed = [...before.filter(item => !after.includes(item)), ...after.filter(item => !before.includes(item))];
          expect(drawnAgain, `cards and connections hover ${index + 1} emphasized or released`).toEqual(expect.arrayContaining(changed));
          expect(drawnAgain.filter(item => !before.includes(item) && !after.includes(item)), `cards and connections hover ${index + 1} drew again without changing them`).toEqual([]);
        }
      }
      if (interaction === "zooming") {
        const camera = diagram.locator(".vue-flow__transformationpane");
        const savesBeforeZoom = server.saves.length;
        const box = (await diagram.locator(".vue-flow__pane").boundingBox())!;
        await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        const positions = await diagram.locator(".vue-flow__node-table").evaluateAll(nodes => nodes.map((node: HTMLElement) => node.style.transform));
        let previous = await camera.getAttribute("style");
        // Real wheel input must change the diagram, not scroll the page, and moves only the camera: no card or
        // connection is drawn again. Each tick out is followed by one in, so a small actor that Fit already shows at
        // the largest zoom still moves. Each tick is its own input, so 12 prove what more would: 36 of them took 17.8 s of
        // a 40.7 s run on the full 130-table ERD (each about half a second drawing 130 cards and 479 connections).
        for (const [index, delta] of Array.from({ length: 12 }, (_, tick) => tick % 2 ? -70 : 70).entries()) {
          const drawnAgain = await drawnAgainBy(() => page.mouse.wheel(0, delta));
          expect(drawnAgain, `cards and connections zoom tick ${index + 1} drew again`).toEqual([]);
          const current = await camera.getAttribute("style");
          expect(current).not.toBe(previous);
          previous = current;
        }
        expect(await diagram.locator(".vue-flow__node-table").evaluateAll(nodes => nodes.map((node: HTMLElement) => node.style.transform))).toEqual(positions);
        await expect(diagram.getByText("Arranging tables…", { exact: true })).toHaveCount(0);
        // The camera is this viewer's own: zooming writes and reloads nothing, neither for a tick nor once it settles
        // (@erd-camera waits past that settling), and the diagram keeps the camera the last tick left.
        expect(server.saves).toHaveLength(view === "ERD" ? savesBeforeZoom : 0);
        await expect(camera).toHaveAttribute("style", previous!);
      }
      await testInfo.attach(`${interaction}-drawn-again`, {
        body: JSON.stringify({ view, interaction, tables: schema.tables.length, shown, drawnAgainByInput }), contentType: "application/json"
      });
      const trace = JSON.parse(String(await browser.stopTracing()));
      tracing = false;
      const { profile } = await profiler.send("Profiler.stop");
      await writeFile(testInfo.outputPath(`${interaction}.cpuprofile`), JSON.stringify(profile));
      await profiler.detach();
      const longestTasks = longestMainThreadTasks(trace.traceEvents, "erd-input", "erd-input-drawn");
      const timingPath = testInfo.outputPath(`${interaction}-frame-latencies.json`);
      await writeFile(timingPath, JSON.stringify({ view, interaction, tables: schema.tables.length, latencies, longestTasks }));
      await testInfo.attach(`${interaction}-frame-latencies`, { path: timingPath, contentType: "application/json" });
      // A coarse backstop for script work that draws nothing again, read in CPU time, not by the clock: for each
      // input, the longest task the main thread ran from just before it until it was drawn. The wall-clock latencies,
      // kept above, also count Playwright's round trips and trace snapshots, the frames and the host's load. On a real
      // schema of 135 tables, 64 in its largest actor, an input's longest task took at most 76 ms in its covering run
      // and 114 ms on 2 CPUs shared with four busy loops, so 250 ms fails only a gross regression; what an input draws
      // again, checked above, is the exact guard.
      expect(longestTasks).toHaveLength(latencies.length);
      expect(Math.max(...longestTasks)).toBeLessThan(250);
      expect(errors).toEqual([]);
    } finally {
      if (tracing) await browser.stopTracing();
      await context.close();
      await server.close();
    }
  });
}

for (const pendingAction of ["remote move", "local column change"]) {
  test(`@erd-routing-race a newer shared layout retires a pending ${pendingAction}`, async ({ browser, baseURL }, testInfo) => {
    const server = await sharedDiagramServer(baseURL!);
    const alice = await browser.newContext({ viewport: { width: 1600, height: 1000 }, extraHTTPHeaders: { "x-erd-user": "alice" } });
    const bob = await browser.newContext({ viewport: { width: 1600, height: 1000 }, extraHTTPHeaders: { "x-erd-user": "bob" } });
    try {
      const first = await alice.newPage();
      const second = await bob.newPage();
      const errors: string[] = [];
      for (const page of [first, second]) page.on("pageerror", error => errors.push(error.message));
      const routing = await controlRoutingWorker(second);
      await openDiagram(first, server.url);
      await openDiagram(second, server.url);
      await poll(server.clients).toBe(2);
      const reset = second.getByRole("button", { name: "Fit", exact: true });
      const orders = '.vue-flow__node[data-id="public.orders"]';
      const position = (page: Page) => page.locator(orders).evaluate((node: HTMLElement) => node.style.transform);
      const initialPosition = await position(second);
      const camera = second.locator(".database-workspace__main > .database-erd .vue-flow__transformationpane");
      const initialCamera = await camera.getAttribute("style");
      const initialSaves = server.saves.length;
      await routing.hold();
      if (pendingAction === "remote move") {
        await dragTable(first, "customers", 80, 60);
      } else {
        await diagramAction(second, "All columns");
      }
      await poll(routing.pending).toBe(1);
      await dragTable(first, "orders", -70, 130);
      const expectedSaves = initialSaves + (pendingAction === "remote move" ? 2 : 1);
      await poll(() => server.saves.length).toBe(expectedSaves);
      await poll(() => position(second)).not.toBe(initialPosition);
      await expect(reset).toBeDisabled();

      // Finish only the older route. The latest real-worker request is still
      // held, so the stale operation must neither unlock controls nor save.
      await routing.release();
      await poll(routing.pending).toBe(1);
      await second.screenshot({ path: testInfo.outputPath("newer-layout-still-routing.png") });
      expect.soft(server.saves).toHaveLength(expectedSaves);
      await expect.soft(reset).toBeDisabled();
      await routing.release();
      await expect(reset).toBeEnabled();
      await poll(() => position(second)).toBe(await position(first));
      expect(await camera.getAttribute("style")).toBe(initialCamera);
      expect(server.saves).toHaveLength(expectedSaves);
      expect(errors).toEqual([]);
    } finally {
      await Promise.allSettled([alice.close(), bob.close()]);
      await server.close();
    }
  });
}

test("shared ERD moves reach another browser without reloads or echo saves", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!);
  const alice = await browser.newContext({ viewport: { width: 1600, height: 1000 }, extraHTTPHeaders: { "x-erd-user": "alice" } });
  const bob = await browser.newContext({ viewport: { width: 1600, height: 1000 }, extraHTTPHeaders: { "x-erd-user": "bob" } });
  try {
    const first = await alice.newPage();
    const second = await bob.newPage();
    await openDiagram(first, server.url);
    await openDiagram(second, server.url);
    await poll(server.clients).toBe(2);
    const customers = '.vue-flow__node[data-id="public.customers"]';
    const orders = '.vue-flow__node[data-id="public.orders"]';
    const position = (page: Page, selector: string) => page.locator(selector).evaluate((node: HTMLElement) => node.style.transform);
    const original = await position(second, customers);
    const camera = await second.locator(".database-workspace__main > .database-erd .vue-flow__transformationpane").getAttribute("style");
    const startSaves = server.saves.length;
    await dragTable(first, "customers", 100, 90);
    await poll(() => server.saves.length).toBe(startSaves + 1);
    await poll(() => position(second, customers)).not.toBe(original);
    await poll(() => position(second, customers)).toBe(await position(first, customers));
    expect(await second.locator(".database-workspace__main > .database-erd .vue-flow__transformationpane").getAttribute("style")).toBe(camera);
    expect(server.saves.at(-1)!.actor).toBe("alice");

    await dragTable(second, "orders", -70, 130);
    await poll(() => server.saves.length).toBe(startSaves + 2);
    await poll(() => position(first, orders)).toBe(await position(second, orders));
    expect(server.saves.at(-1)!.actor).toBe("bob");
    const saved = await position(first, orders);
    await second.reload();
    await second.getByRole("button", { name: "ERD", exact: true }).click();
    await poll(() => position(second, orders)).toBe(saved);
    expect(server.saves).toHaveLength(startSaves + 2);

    await first.getByRole("tab", { name: "Preview", exact: true }).click();
    const hiddenReads = server.reads.filter((actor) => actor === "alice").length;
    await dragTable(second, "customers", 40, 35);
    await poll(() => server.saves.length).toBe(startSaves + 3);
    expect(server.reads.filter((actor) => actor === "alice")).toHaveLength(hiddenReads);
    await first.getByRole("tab", { name: "Dashboard", exact: true }).click();
    await poll(() => position(first, customers)).toBe(await position(second, customers));
    expect(server.saves).toHaveLength(startSaves + 3);

    await diagramAction(second, "Reset positions");
    await poll(() => server.saves.length).toBe(startSaves + 4);
    await poll(() => position(first, customers)).toBe(await position(second, customers));
    await poll(() => position(first, orders)).toBe(await position(second, orders));
    const card = (await first.locator(customers).boundingBox())!;
    await first.mouse.move(card.x + 80, card.y + 18);
    await first.mouse.down();
    await first.mouse.move(card.x + 120, card.y + 65, { steps: 6 });
    const remoteRead = first.waitForResponse((response) => response.request().method() === "GET" &&
      response.url().endsWith(`/database/sessions/${directChatSessionId}`), { timeout: 10_000 });
    await dragTable(second, "orders", 60, 25);
    await (await remoteRead).json();
    await first.evaluate(() => new Promise(requestAnimationFrame));
    await first.mouse.up();
    await poll(() => server.saves.length).toBe(startSaves + 6);
    await poll(() => position(first, orders)).toBe(await position(second, orders));
    await poll(() => position(second, customers)).toBe(await position(first, customers));
  } finally {
    await Promise.allSettled([alice.close(), bob.close()]);
    await server.close();
  }
});

for (const width of [390, 960, 1600]) {
  test(`showing 315 fields preserves every table position and the camera at ${width}px`, async ({ browser, baseURL }) => {
    const server = await sharedDiagramServer(baseURL!, { largeTable: true });
    const context = await browser.newContext({ viewport: { width, height: 1000 } });
    try {
      const page = await context.newPage();
      await openDiagram(page, server.url);
      const jobs = page.locator('.vue-flow__node[data-id="public.Jobs"]');
      const positions = () => page.locator(".database-workspace__main > .database-erd .vue-flow__node").evaluateAll((nodes: HTMLElement[]) =>
        nodes.map((node) => ({ id: node.dataset.id, position: node.style.transform })));
      const initialPositions = await positions();
      const camera = page.locator(".database-workspace__main > .database-erd .vue-flow__transformationpane");
      const initialCamera = await camera.getAttribute("style");
      const initialSaves = server.saves.length;
      await expect(jobs.locator("[data-column]")).toHaveCount(1);

      await diagramAction(page, "All columns");
      await expect(jobs.locator("[data-column]")).toHaveCount(315);
      await poll(() => server.saves.length).toBe(initialSaves + 1);
      expect(await positions()).toEqual(initialPositions);
      expect(await camera.getAttribute("style")).toBe(initialCamera);

      await diagramAction(page, "Keys only");
      await expect(jobs.locator("[data-column]")).toHaveCount(1);
      await jobs.getByRole("button", { name: "Show all 315", exact: true }).click();
      await expect(jobs.locator("[data-column]")).toHaveCount(315);
      await poll(() => server.saves.length).toBe(initialSaves + 3);
      expect(await positions()).toEqual(initialPositions);
      expect(await camera.getAttribute("style")).toBe(initialCamera);

      await jobs.getByRole("button", { name: "Collapse table", exact: true }).click();
      await expect(jobs.locator("[data-column]")).toHaveCount(0);
      await jobs.getByRole("button", { name: "Expand table", exact: true }).click();
      await expect(jobs.locator("[data-column]")).toHaveCount(315);
      await poll(() => server.saves.length).toBe(initialSaves + 5);
      expect(await positions()).toEqual(initialPositions);
      expect(await camera.getAttribute("style")).toBe(initialCamera);

      await diagramAction(page, "Reset positions");
      await poll(() => server.saves.length).toBe(initialSaves + 6);
      expect(await positions()).not.toEqual(initialPositions);
      await expect(jobs.locator("[data-column]")).toHaveCount(315);
    } finally {
      await context.close();
      await server.close();
    }
  });
}


// Each test draws the diagram three times: the first draw, then the column changes or Reset and the return from Data.
// All five draws in one test took 43-48 s on 2 CPUs shared with four busy loops, and more than its 60 s at load 13.
for (const saved of [false, true]) for (const next of ["All columns and Keys only", "Reset positions and a return from Data"]) {
  test(`@erd-dense 130 tables and 479 links remain usable with ${saved ? "saved" : "new"} positions, then ${next}`, async ({ browser, baseURL }) => {
    const schema = denseErdSchema();
    const savedNodes = saved ? schema.tables.slice(0, 126).map((table, index) => ({
      table: table.qualifiedName, x: index % 10 * 420, y: Math.floor(index / 10) * 360
    })) : [];
    const server = await sharedDiagramServer(baseURL!, { schemaOverride: schema, savedLayout: {
      nodes: savedNodes, viewport: { x: 20, y: 20, zoom: 0.3 }
    } });
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    try {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      // The connections are routed in the diagram's layout worker, off the page's thread, which typing needs. The page
      // reverses each routes answer before the diagram reads it: the diagram looks earlier routes up by id, so this
      // changes nothing it computes, only the order it draws the connections in, and routes computed again on the
      // page's thread come out in the schema's order instead. The last answer is kept to compare with the drawing.
      await page.addInitScript(() => {
        const NativeWorker = window.Worker;
        (window as any).erdRoutingRequests = 0;
        window.Worker = class extends NativeWorker {
          constructor(...args: ConstructorParameters<typeof Worker>) {
            super(...args);
            // Added before the diagram's own listener, which then reads the reversed answer from the same event.
            this.addEventListener("message", (event: MessageEvent) => {
              if (!Array.isArray(event.data?.routes)) return;
              const answer = { ...event.data, routes: [...event.data.routes].reverse() };
              Object.defineProperty(event, "data", { value: answer });
              (window as any).erdWorkerRoutes = answer.routes.map((route: any) => ({ id: route.id, points: route.points }));
            });
          }
          postMessage(message: any, ...args: any[]) {
            if (message?.kind === "routes") (window as any).erdRoutingRequests += 1;
            super.postMessage(message, ...args);
          }
        };
      });
      const reset = page.getByRole("button", { name: "Fit", exact: true });
      await openDiagram(page, server.url, { waitForReady: false });
      await poll(() => page.evaluate(() => (window as any).erdRoutingRequests)).toBeGreaterThan(0);
      // Typing lands while the routed connections are drawn.
      const search = page.getByRole("combobox", { name: "Find table or column" });
      await search.fill("table_1");
      await search.press("Escape");
      await expect(page.locator(".database-workspace__main > .database-erd .vue-flow__node")).toHaveCount(130, { timeout: 15_000 });
      await expect(page.locator(".database-workspace__main > .database-erd .vue-flow__edge")).toHaveCount(479, { timeout: 15_000 });
      await expect(reset).toBeEnabled({ timeout: 15_000 });
      // The cost itself, independent of load: every DOM node drawing the cards and connections. Ports
      // are plain elements and connections draw their own paths; a component per port or per
      // connection adds about 1,900 or 1,400 nodes here and fails this ceiling.
      const diagramNodes = await page.locator(".database-workspace__main > .database-erd .vue-flow__transformationpane").evaluate((pane) => {
        const walker = document.createTreeWalker(pane, NodeFilter.SHOW_ALL);
        let count = 0;
        while (walker.nextNode()) count += 1;
        return count;
      });
      expect(diagramNodes).toBeLessThan(19_000);
      await poll(() => server.saves.length).toBe(1);
      // Saved, the first draw is complete: every connection is the worker's last answer, in its order, along its route.
      const { answer, drawn } = await page.evaluate(() => ({
        answer: (window as any).erdWorkerRoutes as Array<{ id: string, points: Array<{ x: number, y: number }> }>,
        drawn: [...document.querySelectorAll(".database-workspace__main > .database-erd .vue-flow__edge-path")]
          .map(path => ({ id: path.id, d: path.getAttribute("d") }))
      }));
      expect(drawn, "the connections drawn against the worker's routes answer").toEqual(answer.map(route => ({ id: route.id, d: erdPolylinePath(route.points)[0] })));
      if (saved) {
        const persisted = new Map((server.saves[0].layout as any).nodes.map(node => [node.table, node]));
        for (const node of savedNodes) expect(persisted.get(node.table)).toMatchObject({ x: node.x, y: node.y });
      }
      if (next === "All columns and Keys only") {
        const positions = () => page.locator(".database-workspace__main > .database-erd .vue-flow__node").evaluateAll((nodes: HTMLElement[]) => nodes.map(node => ({ id: node.dataset.id, position: node.style.transform })));
        const initial = await positions();
        await diagramAction(page, "All columns");
        await poll(() => server.saves.length).toBe(2);
        expect(await positions()).toEqual(initial);
        await expect(page.locator(".database-workspace__main > .database-erd .vue-flow__edge")).toHaveCount(479);
        await diagramAction(page, "Keys only");
        await poll(() => server.saves.length).toBe(3);
      } else {
        // Reset starts in Keys only, the column mode the first draw opens in and the column changes end in.
        await diagramAction(page, "Reset positions");
        // Leave while the worker is active, then return using the warm workspace.
        await page.getByRole("button", { name: "Data", exact: true }).click();
        await page.getByRole("button", { name: "ERD", exact: true }).click();
        await expect(reset).toBeEnabled({ timeout: 15_000 });
        await expect(page.locator(".database-workspace__main > .database-erd .vue-flow__edge")).toHaveCount(479);
      }
      expect(errors).toEqual([]);
    } finally {
      await context.close();
      await server.close();
    }
  });
}

// The CPU time, in ms, of the longest task the page's main thread ran in each window from a `from` performance mark to
// the next `to` mark, from a Chrome trace: each window's first mark names its thread, which a navigation may change,
// and the "toplevel" category records each task it runs as a ThreadControllerImpl::RunTask event whose tdur is the
// thread time it took. A task Chrome records without it, one lasting a microsecond or two such as its tracing's
// WillClearIncrementalState or a DOM timer, counts its wall time, which is never less, and is noted on the test. Every window holds at least the
// task that set its first mark, so a window without tasks means the trace no longer records them, and fails rather
// than measuring nothing.
function longestMainThreadTasks(events: any[], from: string, to: string) {
  const marks = events.filter(event => event.name === from || event.name === to).sort((a, b) => a.ts - b.ts);
  expect(marks.length, `"${from}" and "${to}" marks in the trace`).toBeGreaterThan(0);
  const tasks = events.filter(event => event.ph === "X" && event.name === "ThreadControllerImpl::RunTask");
  const windows = marks.flatMap((start, index) => {
    if (start.name !== from) return [];
    const end = marks[index + 1];
    expect(end?.name, `a "${to}" mark after each "${from}" mark`).toBe(to);
    return [tasks.filter(task => task.pid === start.pid && task.tid === start.tid && task.ts + task.dur >= start.ts && task.ts < end.ts)];
  });
  expect(windows.map(window => window.length), "main-thread tasks traced in each window").not.toContain(0);
  for (const task of windows.flat()) if (task.tdur === undefined) test.info().annotations.push({
    type: "main-thread task without thread time", description: `${task.dur / 1000} ms of wall time counted instead`
  });
  return windows.map(window => Math.max(...window.map(task => (task.tdur ?? task.dur) / 1000)));
}

test("@erd-dense routing worker errors leave an actionable retry and recover", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!);
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(() => {
      const NativeWorker = window.Worker;
      let failed = false;
      window.Worker = class extends NativeWorker {
        postMessage(message: any, ...args: any[]) {
          if (message?.kind === "routes" && !failed) {
            failed = true;
            setTimeout(() => this.dispatchEvent(new MessageEvent("message", { data: { id: message.id, ok: false, error: "Routing worker unavailable" } })), 30);
            return;
          }
          super.postMessage(message, ...args);
        }
      };
    });
    await openDiagram(page, server.url, { waitForReady: false });
    await expect(page.locator('.database-erd__notice[role="alert"]')).toContainText("Routing worker unavailable");
    await page.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(page.locator('.database-erd__notice[role="alert"]')).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Fit", exact: true })).toBeEnabled();
    await expect(page.locator(".database-workspace__main > .database-erd .vue-flow__node")).toHaveCount(2);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
    await server.close();
  }
});

// Layout checks only, so the page opens once on a narrow screen (390px) and once on a wide one (1500px, the chat
// beside the project as a wide screen opens) and moves in place to the other widths of each kind (820px; 1250px and
// 1000px), where it checks everything the width's own test checked, the Overview and Fit controls its opening used
// among them. Each width starts with the copilot closed, as it opens there.
test("@data-overview uses the whole project pane across sidebar breakpoints", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: bookingOverview() });
  const context = await browser.newContext({ viewport: { width: 390, height: 1000 } });
  try {
    const page = await context.newPage();
    const widths = () => page.evaluate(() => {
      const body = document.querySelector(".database-workspace__body")!.getBoundingClientRect();
      const overview = document.querySelector(".database-overview")!.getBoundingClientRect();
      return { body: body.width, overview: overview.width };
    });
    const checkWidth = async () => {
      const width = `${page.viewportSize()!.width}px`;
      // Opening the overview at this width chose its view and fitted it: both controls take a click here.
      await page.getByRole("button", { name: "Overview", exact: true }).click({ trial: true });
      await page.getByRole("button", { name: "Fit", exact: true }).click({ trial: true });
      const fillsPane = (state: string) => poll(async () => { const size = await widths(); return size.overview / size.body; },
        { message: `the overview's share of the project pane at ${width}, ${state}` }).toBeGreaterThan(0.98);
      await fillsPane("as opened");
      const toggle = page.getByRole("button", { name: "Collapse chat", exact: true });
      if (await toggle.isVisible()) {
        await toggle.click();
        await fillsPane("the chat collapsed");
        await page.getByRole("button", { name: "Show chat", exact: true }).click();
        await fillsPane("the chat shown again");
      }
      if ((await widths()).body <= 1180) {
        const copilot = page.getByRole("button", { name: "Copilot", exact: true });
        await copilot.click();
        await fillsPane("the copilot open");
        await copilot.click();
        await expect(copilot).toHaveAttribute("aria-expanded", "false");
      }
    };
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    await checkWidth();
    await atOtherWidths(page, [at(820)], checkWidth);
    await page.setViewportSize(at(1500));
    await showDiagram(page, server.url, { view: "Overview", waitForReady: false });
    await checkWidth();
    await atOtherWidths(page, [at(1250), at(1000)], checkWidth);
  } finally { await context.close(); await server.close(); }
});

test("@data-overview defaults to Overview without SQL and keeps the AI-selected centre through expansion", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: { ...bookingOverview(), rings: [["public.contacts"], ["public.bookings", "public.dogs"]] } });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    const queries = [];
    page.on("request", (request) => { if (request.url().endsWith("/queries")) queries.push(request); });
    await openDiagram(page, server.url, { view: null, waitForReady: false });
    await expect(page.locator(".database-overview")).toBeVisible();
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    expect(queries).toHaveLength(0);
    const tabs = page.locator(".database-workspace__header .v-btn-toggle .v-btn__content");
    await expect(tabs).toHaveText(["Overview", "ERD", "Data"]);
    const boxes = async () => page.locator(".database-overview .vue-flow__node-actor").evaluateAll((elements) => elements.map((element) => {
      const box = element.getBoundingClientRect();
      return { id: element.getAttribute("data-id"), x: box.x + box.width / 2, y: box.y + box.height / 2, width: box.width, height: box.height };
    }));
    let actors = await boxes();
    const centre = actors.find((node) => node.id === "actor:public.contacts")!;
    const others = actors.filter((node) => node !== centre);
    for (const node of others) {
      expect(Math.abs(node.x - centre.x) >= (node.width + centre.width) / 2 ||
        Math.abs(node.y - centre.y) >= (node.height + centre.height) / 2).toBe(true);
    }
    const originalActors = actors;
    const bookings = actors.find((node) => node.id === "actor:public.bookings")!;
    const dogs = actors.find((node) => node.id === "actor:public.dogs")!;
    expect(bookings.width * bookings.height).toBeGreaterThan(dogs.width * dogs.height);
    expect(bookings.width * bookings.height / (dogs.width * dogs.height)).toBeLessThanOrEqual(2.01);
    await page.getByRole("button", { name: "Explore Bookings", exact: true }).click();
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    actors = await boxes();
    expect(actors).toEqual(originalActors);
    expect(queries).toHaveLength(0);
    await page.getByRole("button", { name: "Data overview", exact: true }).click();
    await page.getByRole("button", { name: "Data", exact: true }).click();
    await poll(() => queries.length).toBe(1);
  } finally { await context.close(); await server.close(); }
});

test("@data-overview scoped ERD centres the main table, shares selection, and keeps dragged positions local", async ({ browser, baseURL }, testInfo) => {
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: bookingOverview() });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    const camera = page.locator(".database-overview__map .vue-flow__transformationpane");
    const before = await camera.getAttribute("style");
    await page.getByRole("button", { name: "Explore Bookings", exact: true }).click();
    const details = page.getByRole("region", { name: "ERD for Bookings" });
    await expect(details.locator(".vue-flow__node-table")).toHaveCount(4);
    await expect(details.getByText("Arranging tables…", { exact: true })).toHaveCount(0);
    await expect(details.locator(".database-erd__flow")).toHaveCSS("opacity", "1");
    const positions = await details.locator(".vue-flow__node-table").evaluateAll(elements => elements.map(element => {
      const box = element.getBoundingClientRect();
      return { id: element.getAttribute("data-id"), x: box.x + box.width / 2, y: box.y + box.height / 2 };
    }));
    const main = positions.find(node => node.id === "public.bookings")!;
    const supporting = positions.filter(node => node !== main);
    expect(Math.abs(supporting.reduce((sum, node) => sum + node.x, 0) / supporting.length - main.x)).toBeLessThan(2);
    expect(Math.abs(supporting.reduce((sum, node) => sum + node.y, 0) / supporting.length - main.y)).toBeLessThan(2);
    await page.screenshot({ path: testInfo.outputPath("overview-centred-erd.png") });
    const mainCard = details.locator('[data-id="public.bookings"]');
    const positionBefore = await mainCard.getAttribute("style");
    await dragTable(page, "bookings", 90, 50);
    await expect(mainCard).not.toHaveAttribute("style", positionBefore!);
    await expect(details.locator('.vue-flow__node-table.draggable')).toHaveCount(4);
    await page.getByRole("button", { name: "Fit", exact: true }).click();
    await details.locator('[data-id="public.checklists"] strong').first().click({ timeout: 5000 });
    await expect(details.locator(".database-workspace__table-detail header")).toContainText("checklists");
    await diagramAction(page, "All columns");
    await expect(details.locator('[data-id="public.checklists"]')).toContainText("notes");
    await expect(camera).toHaveAttribute("style", before!);
    await page.keyboard.press("Escape");
    await expect(details).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Explore Bookings", exact: true })).toBeFocused();
    expect(server.saves).toHaveLength(0);
    await page.getByRole("button", { name: "ERD", exact: true }).click();
    await expect(page.locator('.database-erd [data-id="public.bookings"]')).toBeVisible();
    await expect(page.getByText("Arranging tables…", { exact: true })).toHaveCount(0);
    const fullCard = page.locator('.database-erd [data-id="public.bookings"]');
    const fullPosition = await fullCard.getAttribute("style");
    await dragTable(page, "bookings", 90, 50);
    await expect(fullCard).not.toHaveAttribute("style", fullPosition!);
    expect(errors).toEqual([]);
  } finally { await context.close(); await server.close(); }
});

for (const view of ["Overview", "ERD"] as const) {
  test(`@erd-selection-opacity ${view} dims unrelated tables only after selection, never on hover`, async ({ browser, baseURL }, testInfo) => {
    const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: bookingOverview() });
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    try {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await openDiagram(page, server.url, { view, waitForReady: false });
      if (view === "Overview") await page.getByRole("button", { name: "Explore Bookings", exact: true }).click();
      const diagram = page.locator(".database-erd");
      const cards = diagram.locator(".database-erd-node");
      await expect(cards).toHaveCount(view === "Overview" ? 4 : 8);
      await expect(diagram.getByText("Arranging tables…", { exact: true })).toHaveCount(0);
      await page.getByRole("button", { name: "Fit", exact: true }).click();
      await waitForDiagramViewport(page);
      const solidTables = () => cards.evaluateAll(elements => elements.filter(element => getComputedStyle(element).opacity === "1").map(element => element.querySelector("strong")!.textContent).sort());
      const allTables = (await cards.locator("strong").allTextContents()).sort();
      await poll(solidTables).toEqual(allTables);
      // Unselected cards stay the theme's solid surface colour.
      const surface = await cards.first().evaluate(element => `rgb(${getComputedStyle(element).getPropertyValue("--v-theme-surface").split(",").map(part => part.trim()).join(", ")})`);
      expect(surface).toMatch(/^rgb\(\d+, \d+, \d+\)$/u);
      for (const card of await cards.all()) await expect(card).toHaveCSS("background-color", surface);

      // Move the real pointer onto a visible section of an unrelated connection.
      const edge = diagram.getByRole("group", { name: /transactions_invoice_groups_fk$/ });
      const hoverEdge = async () => {
        const point = await edge.locator(".vue-flow__edge-interaction").evaluate((path: SVGPathElement) => {
          for (let fraction = 0.1; fraction < 0.95; fraction += 0.05) {
            const local = path.getPointAtLength(path.getTotalLength() * fraction);
            const point = new DOMPoint(local.x, local.y).matrixTransform(path.getScreenCTM()!);
            if (document.elementFromPoint(point.x, point.y)?.closest(".vue-flow__edge") === path.closest(".vue-flow__edge")) return { x: point.x, y: point.y };
          }
          throw new Error("No visible section of the relationship to hover");
        });
        await page.mouse.move(point.x, point.y);
        await expect(edge.locator(".vue-flow__edge-text")).toHaveCount(2);
      };
      await hoverEdge();
      await poll(solidTables).toEqual(allTables);
      await diagram.locator('[data-id="public.checklists"] strong').click();
      await poll(solidTables).toEqual(["checklists", "invoice_groups"]);
      for (const card of await diagram.locator(".database-erd-node--dimmed").all()) await expect(card).toHaveCSS("opacity", "0.35");
      await hoverEdge();
      await poll(solidTables).toEqual(["checklists", "invoice_groups"]);
      await page.screenshot({ path: testInfo.outputPath(`${view}-selected-neighbours.png`) });
      await diagram.getByRole("button", { name: "Close diagram details", exact: true }).click();
      await poll(solidTables).toEqual(allTables);
      await hoverEdge();
      await page.mouse.down();
      await page.mouse.up();
      await expect(diagram.locator(".database-erd__inspector")).toContainText("Relationship");
      await poll(solidTables).toEqual(["invoice_groups", "transactions"]);
      await diagram.getByRole("button", { name: "Close diagram details", exact: true }).click();
      await poll(solidTables).toEqual(allTables);
      if (view === "Overview") {
        await expect(page.locator(".database-overview__map")).toHaveCSS("opacity", "0.12");
        await diagram.locator('[data-id="public.checklists"] strong').click();
        await page.getByRole("button", { name: "Data overview", exact: true }).click();
        await page.getByRole("button", { name: "Explore Bookings", exact: true }).click();
        await poll(solidTables).toEqual(allTables);
        expect(server.saves).toHaveLength(0);
      }
      expect(errors).toEqual([]);
    } finally { await context.close(); await server.close(); }
  });
}

test("@data-overview main connections reduce clutter while all connections and physical details remain available", async ({ browser, baseURL }) => {
  const schema = dataOverviewSchema();
  const definition = { ...bookingOverview(), mainRelationships: ["contacts_bookings"] };
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: schema, overviewDefinition: definition });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    const lines = page.locator(".database-overview__map .vue-flow__edge");
    await expect(lines).toHaveCount(1);
    const camera = page.locator(".database-overview__map .vue-flow__transformationpane");
    const before = await camera.getAttribute("style");
    await page.getByRole("button", { name: "Overview options", exact: true }).click();
    await page.getByRole("checkbox", { name: "All connections", exact: true }).check();
    await expect(lines).toHaveCount(3);
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    await expect(camera).toHaveAttribute("style", before!);
    await page.getByRole("checkbox", { name: "All connections", exact: true }).uncheck();
    await expect(lines).toHaveCount(1);
    await page.getByRole("button", { name: "Overview options", exact: true }).click();
    await page.getByRole("button", { name: "Explore Bookings", exact: true }).click();
    const details = page.locator(".database-overview__detail");
    await expect(details.locator(".vue-flow__edge")).toHaveCount(3);
    await expect(details.locator(".vue-flow__node-table")).toHaveCount(4);
    await page.getByRole("button", { name: "Data overview", exact: true }).click();
    await server.setOverview({ ...definition, mainRelationships: ["removed_fk"] });
    await overviewAction(page, "Reload overview");
    // One main connection, counted in the singular (2054ea2c5's countText).
    await expect(page.getByRole("alert").filter({ hasText: "1 main connection is missing from the refreshed schema." })).toBeVisible();
    await expect(lines).toHaveCount(0);
    await page.getByRole("button", { name: "Overview options", exact: true }).click();
    await page.getByRole("checkbox", { name: "All connections", exact: true }).check();
    await expect(lines).toHaveCount(3);
  } finally { await context.close(); await server.close(); }
});


// The behaviour runs at 390px, and 768px checks in place what the width changes: framed by that width's Fit (as
// opening frames it), the header, title, map and camera as the detail opens and closes, the ERD controls' height, the
// page not scrolling sideways, the detail's canvas share, and the options panel and its select usable before they are
// used. 768px opens as 390px does (the project's pane alone), so it needs no load of its own. 1600px keeps its own test:
// its first load shows the chat beside the project and it goes on to full screen, a branch no other width takes.
for (const { width, otherWidths } of [{ width: 390, otherWidths: [768] }, { width: 1600, otherWidths: [] as number[] }]) {
  test(`@data-overview compact controls leave the diagram prominent at ${[width, ...otherWidths].join("px and ")}px`, async ({ browser, baseURL }, testInfo) => {
    const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: bookingOverview() });
    const context = await browser.newContext({ viewport: { width, height: 1000 } });
    try {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
      const overviewToolbar = page.getByLabel("Data overview controls");
      // Review for the one ungrouped table (audit_log, counted in the singular by 2054ea2c5's countText), Fit and
      // Overview options.
      await expect(overviewToolbar.getByRole("button")).toHaveCount(3);
      await expect(overviewToolbar.getByRole("button", { name: "Review 1 ungrouped table", exact: true })).toBeVisible();
      const map = page.locator(".database-overview__map");
      const camera = map.locator(".vue-flow__transformationpane");
      // Explores Bookings and returns at `shown` px; `first` is the behaviour's own run, which also checks what no
      // width changes.
      const exploreBookings = async (shown: number, first: boolean) => {
        const headerBefore = await overviewToolbar.boundingBox();
        const mapBefore = await map.boundingBox();
        const cameraBefore = await camera.getAttribute("style");
        const titleBefore = await overviewToolbar.locator("strong").boundingBox();
        await page.getByRole("button", { name: "Explore Bookings", exact: true }).click();
        await expect(overviewToolbar).toBeVisible();
        await expect(overviewToolbar.locator("strong")).toHaveText("Bookings");
        const headerAfter = (await overviewToolbar.boundingBox())!;
        // Up to 700px the labelled Data overview control takes its own header row under the title
        // (Program: database/diagram-exploration); the header grows by that row and the map below gives it up.
        const grown = headerAfter.height - headerBefore!.height;
        if (shown <= 700) {
          const back = (await overviewToolbar.getByRole("button", { name: "Data overview", exact: true }).boundingBox())!;
          expect(back.y).toBeGreaterThanOrEqual(titleBefore!.y + titleBefore!.height);
          expect(grown).toBeGreaterThanOrEqual(back.height);
        } else expect(grown, `the header's growth at ${shown}px`).toBe(0);
        expect({ ...headerAfter, height: headerBefore!.height }).toEqual(headerBefore);
        expect((await overviewToolbar.locator("strong").boundingBox())!.y).toBe(titleBefore!.y);
        expect(await map.boundingBox()).toEqual({ ...mapBefore!, y: mapBefore!.y + grown, height: mapBefore!.height - grown });
        await expect(camera).toHaveAttribute("style", cameraBefore!);
        const details = page.getByRole("region", { name: "ERD for Bookings" });
        const toolbar = page.getByLabel("ERD controls");
        await expect(overviewToolbar.getByLabel("ERD controls")).toBeVisible();
        if (first) await expect(toolbar.getByRole("button")).toHaveCount(2);
        expect((await toolbar.boundingBox())!.height).toBeLessThan(70);
        if (first) await expect(details.getByLabel("ERD controls")).toHaveCount(0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        if (shown === 390) {
          for (const button of await overviewToolbar.getByRole("button").all()) {
            const box = await touchTarget(button);
            expect(box.width).toBeGreaterThanOrEqual(48);
            expect(box.height).toBeGreaterThanOrEqual(48);
          }
        }
        if (first) await expect(details.locator(".database-erd__filters")).toHaveCount(0);
        const detailBox = (await details.boundingBox())!;
        const canvasBox = (await details.locator(".database-erd__canvas").boundingBox())!;
        expect(canvasBox.height / detailBox.height).toBeGreaterThan(0.7);
        await toolbar.getByRole("button", { name: "Diagram options", exact: true }).click();
        const options = page.locator(".database-erd__options");
        if (first) {
          await expect(options.getByRole("button", { name: "Reset positions", exact: true })).toBeVisible();
          await expect(options.getByRole("button", { name: "Saved views", exact: true })).toBeVisible();
          await expect(options.getByRole("button", { name: "Edit table groups", exact: true })).toBeVisible();
        } else await expectUsable(page, ".database-erd__options", `${shown}px`);
        await options.locator(".v-select").click({ timeout: 5000 });
        if (first) {
          await expect(openMenu(page).getByRole("option", { name: "All tables with relationships", exact: true })).toBeVisible();
          await expect(openMenu(page).getByRole("option", { name: "Related tables", exact: true })).toHaveCount(0);
        } else await expectUsable(page, ".database-erd__options", `${shown}px`);
        await openMenu(page).getByRole("option", { name: "All tables", exact: true }).click();
        await diagramAction(page, "All columns");
        if (first) await expect(details.locator('[data-id="public.checklists"]')).toContainText("notes");
        await page.screenshot({ path: testInfo.outputPath(`simplified-${shown}.png`) });
        if (shown === 1600) {
          await diagramAction(page, "Full screen");
          await poll(() => toolbar.evaluate(element => document.fullscreenElement?.contains(element))).toBe(true);
          await expect(toolbar.getByRole("combobox", { name: "Find table or column", exact: true })).toBeVisible();
          await diagramAction(page, "Exit full screen");
          await expect(overviewToolbar.getByLabel("ERD controls")).toBeVisible();
          expect(await overviewToolbar.boundingBox()).toEqual(headerBefore);
        }
        await page.getByRole("button", { name: "Data overview", exact: true }).click();
        await expect(overviewToolbar).toBeVisible();
        expect(await overviewToolbar.boundingBox()).toEqual(headerBefore);
        expect(await map.boundingBox()).toEqual(mapBefore);
        await expect(camera).toHaveAttribute("style", cameraBefore!);
      };
      await exploreBookings(width, true);
      if (otherWidths.length > 0) {
        await atOtherWidths(page, otherWidths.map(at), async (other) => {
          await fitOverview(page);
          await exploreBookings(other.width, false);
        });
      }
      expect(errors).toEqual([]);
    } finally { await context.close().catch(() => {}); await server.close(); }
  });
}

for (const view of ["Overview", "ERD"] as const) {
  test(`@erd-keyboard toolbar Undo and Redo work in ${view}, including fullscreen`, async ({ browser, baseURL }) => {
    const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: bookingOverview() });
    const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
    try {
      const page = await context.newPage();
      await openDiagram(page, server.url, { view, waitForReady: false });
      if (view === "Overview") await page.getByRole("button", { name: "Explore Bookings", exact: true }).click();
      const diagram = page.locator(".database-erd__flow");
      await expect(diagram).toHaveCSS("opacity", "1");
      const checklist = diagram.locator('[data-id="public.checklists"]');
      const toolbar = page.getByLabel("ERD controls");
      const fit = toolbar.getByRole("button", { name: "Fit", exact: true });
      const options = toolbar.getByRole("button", { name: "Diagram options", exact: true });
      const search = toolbar.getByRole("combobox", { name: "Find table or column", exact: true });
      for (const fullscreen of [false, true]) {
        if (fullscreen) {
          await diagramAction(page, "Full screen");
          await poll(() => toolbar.evaluate(element => document.fullscreenElement?.contains(element))).toBe(true);
        }
        for (const modifier of ["Control", "Meta"]) {
          await diagramAction(page, "All columns");
          await expect(checklist).toContainText("notes");
          await search.fill("booking");
          await search.press(`${modifier}+z`);
          await expect(checklist).toContainText("notes");
          await search.fill("");
          await fit.press(`${modifier}+z`);
          await expect(checklist).not.toContainText("notes");
          await expect(fit).toBeEnabled();
          await options.press(`${modifier}+Shift+z`);
          await expect(checklist).toContainText("notes");
          await expect(fit).toBeEnabled();
          await fit.press(`${modifier}+z`);
          await expect(checklist).not.toContainText("notes");
          await expect(fit).toBeEnabled();
        }
      }
      await diagramAction(page, "Exit full screen");
      if (view === "Overview") {
        await expect(page.getByLabel("Data overview controls").getByLabel("ERD controls")).toBeVisible();
        await fit.press("Escape");
        await expect(page.getByRole("region", { name: "ERD for Bookings" })).toHaveCount(0);
      }
    } finally { await context.close(); await server.close(); }
  });
}

test("@data-overview dragging actors persists positions, reroutes connections and preserves scoped ERD isolation", async ({ browser, baseURL }) => {
  const definition = { ...bookingOverview(), mainRelationships: ["contacts_bookings"] };
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: definition });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    const second = await context.newPage();
    await openDiagram(second, server.url, { view: "Overview", waitForReady: false });
    const actor = page.locator('[data-id="actor:public.bookings"]');
    const position = () => actor.evaluate((node: HTMLElement) => node.style.transform);
    const before = await position();
    const path = page.locator(".database-overview__map .vue-flow__edge-path").first();
    const oldRoute = await path.getAttribute("d");
    const box = (await actor.boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + 15);
    await page.mouse.down();
    await page.mouse.move(box.x + 110, box.y + 95, { steps: 8 });
    await expect(path).not.toHaveAttribute("d", oldRoute!);
    await page.mouse.up();
    await poll(async () => JSON.parse(await server.readOverviewFile()).positions?.["public.bookings"]).toBeTruthy();
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    await poll(position).not.toBe(before);
    await expect(page.locator(".database-overview__detail")).toHaveCount(0);
    const moved = await position();
    await poll(() => second.locator('[data-id="actor:public.bookings"]').evaluate((node: HTMLElement) => node.style.transform)).toBe(moved);
    await page.getByRole("button", { name: "Explore Bookings", exact: true }).click();
    await expect(page.locator(".database-overview__detail .vue-flow__node-table")).toHaveCount(4);
    await expect(page.locator(".database-overview__detail .vue-flow__node-table.draggable")).toHaveCount(4);
    await page.getByRole("button", { name: "Data overview", exact: true }).click();
    await poll(position).toBe(moved);
    await page.getByRole("button", { name: "Overview options", exact: true }).click();
    await page.getByRole("checkbox", { name: "All connections", exact: true }).check();
    await expect(page.locator(".database-overview__map .vue-flow__edge")).toHaveCount(3);
    await poll(position).toBe(moved);
    await page.reload();
    await page.getByRole("button", { name: "Overview", exact: true }).click();
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    await poll(position).toBe(moved);
    expect(server.saves).toHaveLength(0);
    await overviewAction(page, "Reset actor positions");
    await poll(async () => JSON.parse(await server.readOverviewFile()).positions).toEqual({});
    await poll(position).toBe(before);
    expect(errors).toEqual([]);
  } finally { await context.close().catch(() => {}); await server.close(); }
});


test("@overview-drag-stability drops stay still and repeated drags work while routing and saving are delayed", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: bookingOverview() });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  let releaseSave = () => {};
  const saved = new Promise<void>(resolve => { releaseSave = resolve; });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const worker = await controlRoutingWorker(page, "overview");
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    const actor = page.locator('[data-id="actor:public.bookings"]');
    const map = page.locator(".database-overview__map");
    const positions = () => map.locator(".vue-flow__node-actor").evaluateAll(nodes => Object.fromEntries(nodes.map((node: HTMLElement) => [node.dataset.id, node.style.transform])));
    const camera = map.locator(".vue-flow__transformationpane");
    const initialCamera = await camera.getAttribute("style");
    const requests: any[] = [];
    await page.route("**/database/sessions/*/overview", async route => {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) await saved;
      await route.continue();
    });
    await worker.hold();
    const before = await positions();
    const box = (await actor.boundingBox())!;
    await page.mouse.move(box.x + 20, box.y + 15);
    await page.mouse.down();
    await page.mouse.move(box.x + 90, box.y + 65, { steps: 8 });
    const dropped = await positions();
    await page.mouse.up();
    await poll(() => requests.length).toBe(1);
    expect(dropped).not.toEqual(before);
    expect(await positions()).toEqual(dropped);
    await expect(actor).toHaveClass(/draggable/);

    // Drag from the description this time, before either the worker or save
    // finishes. A third drop supersedes the second queued save.
    for (const [dx, dy] of [[60, -30], [-30, 50]]) {
      const current = (await actor.boundingBox())!;
      await page.mouse.move(current.x + 25, current.y + current.height / 2);
      await page.mouse.down();
      await page.mouse.move(current.x + 25 + dx, current.y + current.height / 2 + dy, { steps: 8 });
      await page.mouse.up();
    }
    const latest = await positions();
    expect(latest["actor:public.bookings"]).not.toBe(dropped["actor:public.bookings"]);
    expect(Object.fromEntries(Object.entries(latest).filter(([id]) => id !== "actor:public.bookings")))
      .toEqual(Object.fromEntries(Object.entries(before).filter(([id]) => id !== "actor:public.bookings")));
    expect(requests).toHaveLength(1);
    await expect(page.locator(".database-overview__detail")).toHaveCount(0);

    // Observe every DOM mutation and animation frame through stale routing
    // replies and the save acknowledgements, rather than just the final state.
    await page.evaluate(() => {
      const read = () => Object.fromEntries([...document.querySelectorAll(".database-overview__map .vue-flow__node-actor")].map((node: HTMLElement) => [node.dataset.id, node.style.transform]));
      const frames = [read()];
      const observer = new MutationObserver(() => frames.push(read()));
      observer.observe(document.querySelector(".database-overview__map")!, { subtree: true, childList: true, attributes: true, attributeFilter: ["style"] });
      let raf: number;
      const sample = () => { frames.push(read()); raf = requestAnimationFrame(sample); };
      raf = requestAnimationFrame(sample);
      (window as any).stopOverviewFrames = () => { observer.disconnect(); cancelAnimationFrame(raf); return frames; };
    });
    releaseSave();
    await poll(() => requests.length).toBe(2);
    await poll(async () => JSON.parse(await server.readOverviewFile()).positions).toEqual(requests[1].definition.positions);
    await expect(page.getByRole("button", { name: "Explore Bookings", exact: true })).toBeVisible();
    await page.evaluate(() => { (window as any).erdRoutingControl.held = false; });
    while (await worker.pending()) {
      await worker.release();
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      expect(await positions()).toEqual(latest);
    }
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    expect((await page.evaluate(() => (window as any).stopOverviewFrames())).every(frame => JSON.stringify(frame) === JSON.stringify(latest))).toBe(true);
    expect(await camera.getAttribute("style")).toBe(initialCamera);
    expect(requests).toHaveLength(2);
    await page.reload();
    await page.getByRole("button", { name: "Overview", exact: true }).click();
    await poll(positions).toEqual(latest);
    expect(server.saves).toHaveLength(0);
    expect(errors).toEqual([]);
  } finally { releaseSave(); await context.close().catch(() => {}); await server.close(); }
});

test("@overview-drag-stability an acknowledged save and older route cannot interrupt the next active drag", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: bookingOverview() });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  let releaseSave = () => {};
  const gate = new Promise<void>(resolve => { releaseSave = resolve; });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const worker = await controlRoutingWorker(page, "overview");
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    const requests: any[] = [];
    const responses: any[] = [];
    await page.route("**/database/sessions/*/overview", async route => {
      requests.push(route.request().postDataJSON());
      if (requests.length === 1) await gate;
      const response = await route.fetch();
      responses.push(await response.json());
      await route.fulfill({ response });
    });
    await worker.hold();
    const bookings = page.locator('[data-id="actor:public.bookings"]');
    const first = (await bookings.boundingBox())!;
    await page.mouse.move(first.x + 20, first.y + 15);
    await page.mouse.down();
    await page.mouse.move(first.x + 80, first.y + 45, { steps: 8 });
    await page.mouse.up();
    await poll(() => requests.length).toBe(1);
    const dogs = page.locator('[data-id="actor:public.dogs"]');
    const second = (await dogs.boundingBox())!;
    await page.mouse.move(second.x + 20, second.y + 15);
    await page.mouse.down();
    await page.mouse.move(second.x - 30, second.y - 45, { steps: 8 });
    const held = await dogs.evaluate((node: HTMLElement) => node.style.transform);
    const reloaded = page.waitForResponse(response => response.url().endsWith(`/database/sessions/${directChatSessionId}`));
    releaseSave();
    await reloaded;
    await poll(() => responses.length).toBe(1);
    await worker.release();
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    expect(await dogs.evaluate((node: HTMLElement) => node.style.transform)).toBe(held);
    await expect(dogs).toHaveClass(/dragging/);
    await page.mouse.move(second.x - 60, second.y - 20, { steps: 8 });
    const dropped = await dogs.evaluate((node: HTMLElement) => node.style.transform);
    await page.mouse.up();
    await poll(() => responses.length).toBe(2);
    expect(responses.every(response => response.ok)).toBe(true);
    expect(requests[1].baseHash).toBe(responses[0].overview.hash);
    expect(JSON.parse(await server.readOverviewFile()).positions).toEqual(requests[1].definition.positions);
    await page.evaluate(() => { (window as any).erdRoutingControl.held = false; });
    while (await worker.pending()) await worker.release();
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    expect(await dogs.evaluate((node: HTMLElement) => node.style.transform)).toBe(dropped);
    await expect(page.locator(".database-overview__detail")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally { releaseSave(); await context.close().catch(() => {}); await server.close(); }
});

test("@overview-drag-stability a failed save discards queued writes and restores the saved arrangement", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: bookingOverview() });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  let releaseSave = () => {};
  const gate = new Promise<void>(resolve => { releaseSave = resolve; });
  try {
    const page = await context.newPage();
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    const actor = page.locator('[data-id="actor:public.bookings"]');
    const position = () => actor.evaluate((node: HTMLElement) => node.style.transform);
    const before = await position();
    let writes = 0;
    await page.route("**/database/sessions/*/overview", async route => {
      writes += 1;
      await gate;
      await route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ ok: false, error: "The data overview changed. Reload it before saving your grouping." }) });
    });
    for (const [dx, dy] of [[60, 50], [-30, 40]]) {
      const box = (await actor.boundingBox())!;
      await page.mouse.move(box.x + 20, box.y + 15);
      await page.mouse.down();
      await page.mouse.move(box.x + 20 + dx, box.y + 15 + dy, { steps: 8 });
      await page.mouse.up();
    }
    expect(await position()).not.toBe(before);
    await poll(() => writes).toBe(1);
    releaseSave();
    await poll(position).toBe(before);
    expect(JSON.parse(await server.readOverviewFile()).positions).toBeUndefined();
    expect(writes).toBe(1);
    await expect(actor).toHaveClass(/draggable/);
    await expect(page.getByText("The data overview changed. Reload it before saving your grouping.").first()).toBeVisible();
  } finally { releaseSave(); await context.close().catch(() => {}); await server.close(); }
});

test("@erd-controls saved views, groups, filters and fullscreen remain usable from options", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!);
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await openDiagram(page, server.url);
    await diagramAction(page, "Edit table groups");
    const groupDialog = page.getByRole("dialog");
    await groupDialog.getByRole("textbox", { name: "Group name", exact: true }).fill("Customers only");
    await groupDialog.getByRole("combobox", { name: "Tables in group", exact: true }).fill("customers");
    await openMenu(page).getByRole("option", { name: "customers", exact: true }).click();
    await groupDialog.getByRole("button", { name: "Save group", exact: true }).click();
    await expect(groupDialog).toBeHidden();
    const options = page.locator(".database-erd__options");
    if (!await options.isVisible()) await page.getByRole("button", { name: "Diagram options", exact: true }).click();
    await options.locator(".v-select").click({ timeout: 5000 });
    await openMenu(page).getByRole("option", { name: "Customers only", exact: true }).click();
    await expect(page.locator('.database-erd .vue-flow__node:visible')).toHaveCount(1);
    await options.getByRole("button", { name: "Saved views", exact: true }).click();
    await page.getByText("Save view…", { exact: true }).click();
    await page.getByRole("textbox", { name: "View name", exact: true }).fill("Customer view");
    await page.getByRole("button", { name: "Save view", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeHidden();
    if (!await options.isVisible()) await page.getByRole("button", { name: "Diagram options", exact: true }).click();
    await options.locator(".v-select").click({ timeout: 5000 });
    await openMenu(page).getByRole("option", { name: "All tables", exact: true }).click();
    await expect(page.locator('.database-erd .vue-flow__node:visible')).toHaveCount(2);
    await options.getByRole("button", { name: "Saved views", exact: true }).click();
    await page.getByText("Customer view", { exact: true }).click();
    await expect(page.locator('.database-erd .vue-flow__node:visible')).toHaveCount(1);
    await diagramAction(page, "Full screen");
    await poll(() => page.evaluate(() => document.fullscreenElement?.classList.contains("database-erd"))).toBe(true);
    await diagramAction(page, "Exit full screen");
    await poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false);
    expect(errors).toEqual([]);
  } finally { await context.close().catch(() => {}); await server.close(); }
});

test("@erd-controls a saved view chosen while the previous change is saving stays shown", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!);
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  let releaseSave = () => {};
  const gate = new Promise<void>(resolve => { releaseSave = resolve; });
  try {
    const page = await context.newPage();
    await openDiagram(page, server.url);
    const visibleTables = page.locator('.database-erd .vue-flow__node:visible');
    const options = page.locator(".database-erd__options");
    const openOptions = async () => {
      if (!await options.isVisible()) await page.getByRole("button", { name: "Diagram options", exact: true }).click();
    };
    await diagramAction(page, "Edit table groups");
    const groupDialog = page.getByRole("dialog");
    await groupDialog.getByRole("textbox", { name: "Group name", exact: true }).fill("Customers only");
    await groupDialog.getByRole("combobox", { name: "Tables in group", exact: true }).fill("customers");
    await openMenu(page).getByRole("option", { name: "customers", exact: true }).click();
    await groupDialog.getByRole("button", { name: "Save group", exact: true }).click();
    await expect(groupDialog).toBeHidden();
    await openOptions();
    await options.locator(".v-select").click({ timeout: 5000 });
    await openMenu(page).getByRole("option", { name: "Customers only", exact: true }).click();
    await expect(visibleTables).toHaveCount(1);
    await options.getByRole("button", { name: "Saved views", exact: true }).click();
    await page.getByText("Save view…", { exact: true }).click();
    await page.getByRole("textbox", { name: "View name", exact: true }).fill("Customer view");
    await page.getByRole("button", { name: "Save view", exact: true }).click();
    await expect(page.getByRole("dialog")).toBeHidden();
    type SavedLayout = { activeGroup: string; views: { activeGroup: string }[] };
    const lastSave = () => server.saves.at(-1)?.layout as SavedLayout | undefined;
    await poll(() => lastSave()?.views.length).toBe(1);
    const viewGroup = lastSave()!.views[0].activeGroup;
    expect(viewGroup).not.toBe("");

    // Showing all tables saves, and that save goes out only as the saved view is clicked, so its acknowledgement
    // arrives while the view is still being drawn: it must not put all tables back.
    let heldSaves = 0;
    await page.route("**/database/sessions/*/layout", async route => {
      heldSaves += 1;
      await gate;
      await route.continue();
    });
    await page.exposeFunction("releaseLayoutSave", () => releaseSave());
    await openOptions();
    await options.locator(".v-select").click({ timeout: 5000 });
    await openMenu(page).getByRole("option", { name: "All tables", exact: true }).click();
    await expect(visibleTables).toHaveCount(2);
    await poll(() => heldSaves).toBe(1);
    await openOptions();
    await options.getByRole("button", { name: "Saved views", exact: true }).click();
    const customerView = page.getByText("Customer view", { exact: true });
    await customerView.evaluate(element => element.addEventListener("click", () => {
      void (window as typeof window & { releaseLayoutSave: () => Promise<void> }).releaseLayoutSave();
    }, { capture: true, once: true }));
    await customerView.click();
    await poll(() => lastSave()?.activeGroup).toBe(viewGroup);
    await expect(visibleTables).toHaveCount(1);
  } finally { releaseSave(); await context.close().catch(() => {}); await server.close(); }
});

// The camera (zoom and pan) is each viewer's own (27 Dec 2026 data pass): it once saved 600 ms after a gesture settled,
// writing the whole shared layout and making every viewer reload, and closing the page cancelled that pending save. Now
// a zoom saves nothing, open or closed, and a shared save neither carries the camera nor moves this viewer's.
test("@erd-camera zoom saves nothing, and a shared save neither carries nor moves this viewer's camera", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!);
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    const sent: unknown[] = [];
    page.on("request", request => { if (request.method() === "PUT" && request.url().endsWith("/layout")) sent.push(request.postDataJSON()); });
    await openDiagram(page, server.url);
    await waitForDiagramViewport(page);
    const diagram = page.locator(".database-erd");
    const camera = diagram.locator(".vue-flow__transformationpane");
    const box = (await diagram.locator(".vue-flow__pane").boundingBox())!;
    const before = server.saves.length;
    const sentBefore = sent.length;
    const fitted = await camera.getAttribute("style");
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, -100);
    await waitForDiagramViewport(page);
    const zoomed = await camera.getAttribute("style");
    expect(zoomed).not.toBe(fitted);
    // jskit-test: fixed-wait - the window, past the 600 ms after which a settled camera was once saved, in which an open view must send no save for a zoom: a save that never comes has no event the test could wait for, so only time past that settling shows none comes
    await new Promise(resolve => setTimeout(resolve, 850));
    expect(server.saves).toHaveLength(before);
    expect(sent).toHaveLength(sentBefore);
    await expect(camera).toHaveAttribute("style", zoomed!);
    // A shared change saves once, at once, with no camera, and leaves this viewer's camera where it was.
    await diagramAction(page, "All columns");
    await poll(() => server.saves.length).toBe(before + 1);
    expect(sent).toHaveLength(sentBefore + 1);
    expect((sent.at(-1) as { layout: Record<string, unknown> }).layout).not.toHaveProperty("viewport");
    expect(server.saves.at(-1)!.layout).not.toHaveProperty("viewport");
    await waitForDiagramViewport(page);
    await expect(camera).toHaveAttribute("style", zoomed!);
    // All columns grows the cards, so the zoom that closing must not save starts over bare canvas, not a card's columns.
    const bare = await diagram.locator(".vue-flow__pane").evaluate((pane) => {
      const { left, top, width, height } = pane.getBoundingClientRect();
      for (let y = top + height / 2; y < top + height - 4; y += 16) for (let x = left + 8; x < left + width - 8; x += 16) {
        if (document.elementFromPoint(x, y) === pane) return { x, y };
      }
      return null;
    });
    expect(bare, "bare canvas to zoom over").not.toBeNull();
    await page.mouse.move(bare!.x, bare!.y);
    await page.mouse.wheel(0, 100);
    await expect(camera).not.toHaveAttribute("style", zoomed!);
    expect(server.saves).toHaveLength(before + 1);
    await page.close();
    // jskit-test: fixed-wait - the window, past the 600 ms after which a settled camera was once saved, in which a closed view must send no save: once closed, the page can report nothing, and a save sent as it closes (a keepalive fetch or beacon, which the browser delivers after the page is gone) or by a timer that outlived it has no event the test could wait for, so only time past that settling shows none comes
    await new Promise(resolve => setTimeout(resolve, 850));
    expect(server.saves).toHaveLength(before + 1);
  } finally { await context.close(); await server.close(); }
});


test("@overview-transition details fade in at their final positions while the overview stays still", async ({ browser, baseURL }, info) => {
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: bookingOverview() });
  // The fade is the subject, and reduced motion, which the browser tests ask for, ends it at once.
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, reducedMotion: "no-preference" });
  try {
    const page = await context.newPage();
    const worker = await controlRoutingWorker(page);
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    const overview = page.locator(".database-overview__map");
    const before = await overview.boundingBox();
    const backgroundCamera = await overview.locator(".vue-flow__transformationpane").getAttribute("style");
    await worker.hold();
    await page.getByRole("button", { name: "Explore Bookings", exact: true }).click();
    await poll(worker.pending).toBe(1);
    const diagram = page.locator(".database-overview__detail .database-erd__flow");
    await expect(diagram).toHaveCSS("opacity", "0");
    await expect(page.getByText("Preparing diagram…", { exact: true })).toBeVisible();
    expect(await overview.boundingBox()).toEqual(before);
    await expect(overview.locator(".vue-flow__transformationpane")).toHaveAttribute("style", backgroundCamera!);
    await page.screenshot({ path: info.outputPath("preparing.png") });
    // The fade is read from the transition itself, not counted in the frames this host draws: a starved renderer can
    // draw the whole 160 ms in one frame. The watch is in place before the routes are released and sees, in the same
    // task, the diagram made visible: that starts an opacity transition from 0 to 1, and what the diagram shows then,
    // in every frame until it is opaque and once arranging has ended (Fit is enabled again) is the same camera and
    // table positions.
    const transition = await diagram.evaluateHandle(element => ({ read: new Promise<{ fade: Record<string, number> | null, shown: string[] }>(resolve => {
      const view = () => JSON.stringify({
        camera: element.querySelector(".vue-flow__transformationpane")?.getAttribute("style"),
        nodes: Array.from(element.querySelectorAll<HTMLElement>(".vue-flow__node"), node => node.style.transform)
      });
      const shown: string[] = [];
      let fade: Record<string, number> | null = null;
      const sample = () => {
        shown.push(view());
        if (Number(getComputedStyle(element).opacity) === 1) resolve({ fade, shown });
        else requestAnimationFrame(sample);
      };
      const observer = new MutationObserver(() => {
        if (!element.classList.contains("database-erd__flow--ready")) return;
        observer.disconnect();
        // getAnimations() applies the class first, so it lists the transition the class starts.
        const opacity = element.getAnimations().find(animation => (animation as CSSTransition).transitionProperty === "opacity");
        if (opacity) {
          const [from, to] = opacity.effect!.getKeyframes().map(keyframe => Number(keyframe.opacity));
          fade = { duration: Number(opacity.effect!.getComputedTiming().duration), from, to };
        }
        sample();
      });
      observer.observe(element, { attributes: true, attributeFilter: ["class"] });
    }) }));
    await worker.release();
    await expect(diagram).toHaveCSS("opacity", "1");
    await expect(page.getByText("Preparing diagram…", { exact: true })).toHaveCount(0);
    const { fade, shown } = await transition.evaluate(({ read }) => read);
    await expect(page.getByTitle("Fit diagram")).toBeEnabled();
    shown.push(await diagram.evaluate(element => JSON.stringify({
      camera: element.querySelector(".vue-flow__transformationpane")?.getAttribute("style"),
      nodes: Array.from(element.querySelectorAll<HTMLElement>(".vue-flow__node"), node => node.style.transform)
    })));
    expect(fade).toMatchObject({ from: 0, to: 1 });
    expect(fade!.duration).toBeGreaterThan(0);
    expect(new Set(shown).size).toBe(1);
    expect(await overview.boundingBox()).toEqual(before);
    await expect(overview.locator(".vue-flow__transformationpane")).toHaveAttribute("style", backgroundCamera!);
    await page.screenshot({ path: info.outputPath("ready.png") });
    await page.getByRole("button", { name: "Data overview", exact: true }).click();
    await page.getByRole("button", { name: "Explore Bookings", exact: true }).click();
    await poll(worker.pending).toBe(1);
    await expect(diagram).toHaveCSS("opacity", "0");
    await worker.release();
    await expect(diagram).toHaveCSS("opacity", "1");
    await expect(overview.locator(".vue-flow__transformationpane")).toHaveAttribute("style", backgroundCamera!);
  } finally { await context.close(); await server.close(); }
});


test("@overview-spacing saved positions stay intact until Reset fits nine actors in compact rings", async ({ browser, baseURL }, info) => {
  const schema = denseErdSchema();
  const names = ["Bookings", "Staff & Availability", "Clients & Pets", "Catalogue & Resources", "Grooming Visits", "Daycare", "Communications", "Workspaces & Access", "Finance & Retail"];
  const definition = {
    version: 1,
    actors: names.map((name, index) => {
      const tables = schema.tables.slice(index * 15, (index + 1) * 15).map(table => table.qualifiedName);
      return { name, table: tables[0], tables, description: `${name} and supporting information` };
    }),
    mainRelationships: Array.from({ length: 8 }, (_, index) => `fk_${(index + 1) * 15 - 1}`)
  };
  const overview = {
    ...definition,
    rings: [[definition.actors[0].table], definition.actors.slice(1, 5).map(actor => actor.table), definition.actors.slice(5).map(actor => actor.table)],
    positions: Object.fromEntries(definition.actors.map((actor, index) => [actor.table, { x: index % 3 * 1400, y: Math.floor(index / 3) * 1000 }]))
  };
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: schema, overviewDefinition: overview });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    const map = page.locator(".database-overview__map");
    const camera = map.locator(".vue-flow__transformationpane");
    const originalCamera = await camera.getAttribute("style");
    const savedCoordinates = Object.fromEntries(await map.locator(".vue-flow__node-actor").evaluateAll(nodes => nodes.map((node: HTMLElement) => [node.dataset.id!.slice(6), node.style.transform])));
    for (const [table, { x, y }] of Object.entries(overview.positions)) {
      expect(savedCoordinates[table]).toBe(`translate(${x}px, ${y}px)`);
    }
    expect(JSON.parse(await server.readOverviewFile()).positions).toEqual(overview.positions);
    await overviewAction(page, "Reload overview");
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    expect(Object.fromEntries(await map.locator(".vue-flow__node-actor").evaluateAll(nodes => nodes.map((node: HTMLElement) => [node.dataset.id!.slice(6), node.style.transform])))).toEqual(savedCoordinates);
    await overviewAction(page, "Reset actor positions");
    await poll(async () => JSON.parse(await server.readOverviewFile()).positions).toEqual({});
    await expect(page.getByText("Arranging actors…")).toHaveCount(0);
    await expect(camera).not.toHaveAttribute("style", originalCamera!);
    const bounds = (await map.boundingBox())!;
    const cards = await map.locator(".vue-flow__node-actor").all();
    expect(cards).toHaveLength(9);
    await expect(page.locator(".database-overview [role=alert]")).toHaveCount(0);
    for (const card of cards) {
      const box = (await card.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(bounds.x);
      expect(box.y).toBeGreaterThanOrEqual(bounds.y);
      expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width);
      expect(box.y + box.height).toBeLessThanOrEqual(bounds.y + bounds.height);
      expect(box.width).toBeGreaterThan(280);
    }
    await page.screenshot({ path: info.outputPath("nine-actors.png") });
  } finally { await context.close(); await server.close(); }
});

test("@overview-escape Escape closes table details from the sidebar, cards and empty canvas", async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!, { schemaOverride: dataOverviewSchema(), overviewDefinition: bookingOverview() });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    await openDiagram(page, server.url, { view: "Overview", waitForReady: false });
    const camera = page.locator(".database-overview__map .vue-flow__transformationpane");
    const cameraBefore = await camera.getAttribute("style");
    const explore = page.getByRole("button", { name: "Explore Bookings", exact: true });
    const details = page.getByRole("region", { name: "ERD for Bookings" });
    // The card and the canvas come first, while the diagram shows the whole actor as it first opened. Locating a
    // table from the sidebar zooms onto it and saves that camera for the next opening, unless Escape closes the
    // diagram before the zoom ends, so after one the Bookings card may be out of view, to the left.
    const targets = [
      details.locator('[data-id="public.bookings"] header'),
      details.locator(".vue-flow__pane"),
      details.getByRole("button", { name: "invoice_groups table", exact: false }),
      details.locator(".database-table-list__column").first()
    ];
    for (const target of targets) {
      await explore.click();
      await expect(details.locator(".database-erd__flow")).toHaveCSS("opacity", "1");
      await target.click({ position: { x: 4, y: 4 } });
      await page.keyboard.press("Escape");
      await expect(details).toHaveCount(0);
      await expect(camera).toHaveAttribute("style", cameraBefore!);
      await expect(explore).toBeFocused();
    }
  } finally { await context.close(); await server.close(); }
});

for (const width of [960, 1600]) {
  test(`@erd-continuity scoped drag, Data return and selected-table Copilot at ${width}px`, async ({ browser, baseURL }, testInfo) => {
    const schema = dataOverviewSchema();
    const extra = Array.from({ length: 40 }, (_, index) => ({ ...schema.tables[0], name: `extra_${index}`, qualifiedName: `public.extra_${index}` }));
    schema.tables.unshift(...extra);
    const server = await sharedDiagramServer(baseURL!, { schemaOverride: schema, overviewDefinition: bookingOverview() });
    const context = await browser.newContext({ viewport: { width, height: 1000 } });
    try {
      const page = await context.newPage();
      const errors: string[] = [];
      page.on('pageerror', error => errors.push(error.message));
      await openDiagram(page, server.url, { view: 'Overview', waitForReady: false });
      await page.getByRole('button', { name: 'Explore Bookings', exact: true }).click();
      const details = page.getByRole('region', { name: 'ERD for Bookings' });
      await expect(details.locator('.database-erd__flow--ready')).toBeVisible();
      const sidebar = details.getByRole('complementary', { name: 'Actor tables and fields' });
      await sidebar.getByRole('button', { name: 'transactions table', exact: false }).click();
      const table = details.locator('[data-id="public.transactions"]');
      await table.locator('header').hover();
      const original = await table.getAttribute('style');
      await dragTable(page, 'transactions', 50, 30);
      await expect(table).not.toHaveAttribute('style', original!);
      await expect(details.getByText('Arranging tables…', { exact: true })).toHaveCount(0);
      const position = await table.getAttribute('style');
      const camera = details.locator('.vue-flow__transformationpane');
      const viewport = await camera.getAttribute('style');
      await table.evaluate(node => { (window as any).retainedErdTable = node; });
      await details.getByRole('button', { name: 'Open data', exact: true }).click();
      await expect(page.getByRole('button', { name: 'Show Bookings', exact: true })).toBeVisible();
      const navigation = page.locator('.database-workspace__navigator');
      const selected = navigation.locator('.database-workspace__table-button--active');
      await expect(selected).toContainText('transactions');
      expect(await selected.evaluate(node => {
        const item = node.getBoundingClientRect();
        const list = node.parentElement!.getBoundingClientRect();
        return item.top >= list.top - 1 && item.bottom <= list.bottom + 1;
      })).toBe(true);
      expect(await navigation.locator('.database-workspace__nav-scroll').evaluate(node => node.scrollTop)).toBeGreaterThan(0);
      await page.getByRole('button', { name: 'Copilot', exact: true }).click();
      await expect(page.locator('.database-workspace__assistant-context')).toHaveText('Table: public.transactions');
      await page.getByPlaceholder('Ask about this table…').fill('Explain this table to me');
      await page.getByRole('button', { name: 'Ask database copilot', exact: true }).click();
      await expect(page.getByText('Explanation of public.transactions', { exact: true })).toBeVisible();
      expect((server.assistantRequests[0] as any).messages.at(-1)).toMatchObject({ content: 'Explain this table to me', table: 'public.transactions' });
      await page.getByRole('button', { name: 'Collapse database copilot', exact: true }).click();
      await page.getByRole('button', { name: 'Show Bookings', exact: true }).click();
      await expect(details).toBeVisible();
      expect(await table.evaluate(node => node === (window as any).retainedErdTable)).toBe(true);
      await expect(table).toHaveAttribute('style', position!);
      await expect(camera).toHaveAttribute('style', viewport!);
      await page.screenshot({ path: testInfo.outputPath(`return-to-diagram-${width}.png`) });
      expect(errors).toEqual([]);
    } finally { await context.close(); await server.close(); }
  });
}

test('@erd-continuity agent moves appear with the inspected connection paths and survive Data return', async ({ browser, baseURL }) => {
  const server = await sharedDiagramServer(baseURL!, { largeTable: true });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  try {
    const page = await context.newPage();
    await openDiagram(page, server.url);
    await poll(server.clients).toBe(1);
    const erd = page.locator('.database-workspace__main > .database-erd');
    const node = erd.locator('[data-id="public.orders"]');
    await poll(async () => (await server.readErd()).connections.length).toBe(1);
    const before = await server.readErd();
    const moved = await server.moveErd({ revision: before.revision, moves: [{ table: 'public.orders', x: 750, y: 180 }] });
    expect(moved.ok, moved.error).toBe(true);
    await expect(node).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 750, 180)');
    const paths = erd.locator('.vue-flow__edge-path');
    const points = moved.connections[0].points;
    const expectedPath = points.map((point, index) => `${index ? 'L' : 'M'}${point.x} ${point.y}`).join('');
    await expect(paths.first()).toHaveAttribute('d', expectedPath);
    await node.locator('header').click();
    await erd.getByRole('button', { name: 'Open data', exact: true }).click();
    await page.getByRole('button', { name: 'Show ERD', exact: true }).click();
    await expect(node).toHaveCSS('transform', 'matrix(1, 0, 0, 1, 750, 180)');
    await expect(paths.first()).toHaveAttribute('d', expectedPath);
  } finally { await context.close(); await server.close(); }
});
