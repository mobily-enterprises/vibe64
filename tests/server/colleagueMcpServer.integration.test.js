import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createServer } from "../../server.js";

// The installed editor serves Colleague's MCP door: its OAuth metadata and endpoints, the Connected agents page's
// own routes (a loopback browser approves, as the standalone editor's person), and the MCP endpoint itself.

const previousNamespace = process.env.VIBE64_RUNTIME_NAMESPACE;
const REDIRECT = "http://127.0.0.1:47000/callback";
let temporaryRoot;
let app;
let origin;

before(async () => {
  temporaryRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-colleague-mcp-server-"));
  process.env.VIBE64_RUNTIME_NAMESPACE = `colleague-mcp-${process.pid}`;
  app = await createServer({
    // This editor's own app, whatever VIBE64_APP_ROOT the caller's environment names (a Vibe64 session's names its
    // host's installed editor, which made /mcp a 404 here).
    appRoot: fileURLToPath(new URL("../..", import.meta.url)),
    managedSourceRoot: path.join(temporaryRoot, "managed"),
    projectsRoot: path.join(temporaryRoot, "projects"),
    systemRoot: path.join(temporaryRoot, "state")
  });
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
});

after(async () => {
  try {
    try { await app?.vibe64CapabilityRuntime?.shutdown(); }
    finally { await app?.close(); }
  } finally {
    if (previousNamespace === undefined) delete process.env.VIBE64_RUNTIME_NAMESPACE;
    else process.env.VIBE64_RUNTIME_NAMESPACE = previousNamespace;
    if (temporaryRoot) await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test("the editor signs an agent in through its own page and serves it Colleague's MCP tools", { timeout: 30000 }, async t => {
  const browser = (url, options = {}) => fetch(`${origin}${url}`, { ...options, signal: t.signal,
    headers: { Origin: origin, ...(options.body ? { "content-type": "application/json" } : {}), ...options.headers } });

  const challengeResponse = await fetch(`${origin}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(challengeResponse.status, 401);
  assert.match(challengeResponse.headers.get("www-authenticate"), /resource_metadata=".*\/\.well-known\/oauth-protected-resource\/mcp"/u);
  const metadata = await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json();
  assert.equal(metadata.issuer, origin);

  const client = await (await fetch(metadata.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude Code", redirect_uris: [REDIRECT] }) })).json();
  const verifier = randomBytes(32).toString("base64url");
  const authorize = await fetch(`${metadata.authorization_endpoint}?${new URLSearchParams({ response_type: "code", client_id: client.client_id,
    redirect_uri: REDIRECT, state: "xyz", code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256" })}`, { redirect: "manual" });
  assert.equal(authorize.status, 302);
  const page = new URL(authorize.headers.get("location"), origin);
  assert.equal(page.pathname, "/app/connected-agents");
  const requestId = page.searchParams.get("request");

  const shown = await browser(`/api/vibe64/colleague/agents/requests?requestId=${encodeURIComponent(requestId)}`);
  assert.equal(shown.status, 200, await shown.clone().text());
  assert.equal((await shown.json()).clientName, "Claude Code");
  const answered = await browser("/api/vibe64/colleague/agents/requests", { method: "POST", body: JSON.stringify({ requestId, approve: true }) });
  assert.equal(answered.status, 200, await answered.clone().text());
  const back = new URL((await answered.json()).redirectTo);
  assert.equal(back.searchParams.get("state"), "xyz");

  const tokens = await (await fetch(metadata.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", client_id: client.client_id, code: back.searchParams.get("code"),
      redirect_uri: REDIRECT, code_verifier: verifier }).toString() })).json();
  assert.equal(tokens.token_type, "Bearer");

  const mcp = new Client({ name: "Claude Code", version: "1.0.0" });
  await mcp.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${tokens.access_token}` } }
  }));
  t.after(() => mcp.close());
  const tools = (await mcp.listTools()).tools.map(tool => tool.name);
  assert.ok(tools.includes("send_message") && tools.includes("watch"));
  assert.ok(tools.includes("request_secret"), "secrets go through secure requests");
  // Save is the person's own answer in the session's chat, or the Save button (the owner, 22 Dec 2026): no tool saves.
  assert.equal(tools.includes("save_session"), false);
  const projects = await mcp.callTool({ name: "list_projects", arguments: {} });
  assert.equal(projects.isError, undefined, projects.content?.[0]?.text);
  assert.ok(Array.isArray(projects.structuredContent.projects));
  const sources = await mcp.callTool({ name: "list_watch_sources", arguments: {} });
  assert.ok(sources.structuredContent.sources.some(source => source.source === "publication"), "a project's release can be watched");

  const listed = await (await browser("/api/vibe64/colleague/agents")).json();
  assert.deepEqual(listed.agents.map(agent => agent.clientName), ["Claude Code"]);
  // A tool cannot approve or list grants: those operations are the person's browser's only.
  const refused = await mcp.callTool({ name: "approve_agent", arguments: {} });
  assert.equal(refused.isError, true);
});
