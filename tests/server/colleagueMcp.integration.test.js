import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import Fastify from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { ElicitRequestSchema, ErrorCode, LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { AppError, createEventRuntime } from "@jskit-ai/kernel/server/runtime";
import { createSchema } from "@jskit-ai/kernel/shared/validators";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { numberedQuestionSubmissionText, parseNumberedQuestionPrompt } from "@jskit-ai/assistant-core/shared/conversation";
import { createWatchSources } from "../../packages/vibe64-colleague/src/server/watchSources.js";
import { createWatchReading } from "../../packages/vibe64-colleague/src/server/watchReading.js";
import { sessionSaveWatchSource } from "../../packages/vibe64-colleague/src/server/sessionSaveWatch.js";
import { createColleagueMcp } from "../../packages/vibe64-colleague/src/server/mcp/colleagueMcp.js";
import { registerMcpOAuthRoutes } from "../../packages/vibe64-colleague/src/server/mcp/mcpOAuth.js";
import {
  ACTION_AGENT_REQUEST_ANSWER,
  ACTION_AGENT_REQUEST_READ,
  ACTION_AGENT_REVOKE,
  ACTION_AGENT_TOKEN_CREATE,
  ACTION_AGENT_TOKEN_REVOKE,
  ACTION_AGENTS_READ,
  createMcpAccessActions
} from "../../packages/vibe64-colleague/src/server/mcp/mcpAccessActions.js";

// Colleague's MCP door end to end with the official MCP SDK client over real HTTP: MCP's OAuth sign-in (protected
// resource metadata, dynamic registration, PKCE, the person's approval through the editor's own actions), the tools
// over the application's actions, and a watch's reply delivered as a notification on the open stream. The session
// layer is a stand-in chat that answers each message and publishes the session's change event, as the editor does;
// the host's access rule is a stand-in for a host's context contributor: requestless work resolves its person afresh
// through the context's resolver (as a host's assistant runtime does), and a person opens only their projects.

const QUESTION = "Before I start:\n\n[1] Which database should the shop use?\nPossible answers:\n- Postgres (recommended)\n- SQLite\n" +
  "[2] Keep the old checkout page?\nPossible answers:\n- Yes\n- No";

let root;
let app;
let origin;
let mcp;
let actions;
let events;
const people = new Map([
  ["ada", { username: "ada", preferredName: "Ada", role: "owner" }],
  ["bob", { username: "bob", preferredName: "Bob", role: "member" }]
]);
const projectAccess = { shop: new Set(["ada"]), other: new Set(["bob"]) };
const chats = new Map();
const sent = [];
const interrupts = [];
let logReads = 0;
let elicitations = [];

function chat(sessionId, projectSlug) {
  const value = { sessionId, projectSlug, turns: [], active: false, saveStatus: "", unsaved: true };
  chats.set(sessionId, value);
  return value;
}

function publishSession(sessionId) {
  return events.publish({ type: "entity.changed", source: "vibe64", entity: "session", entityId: sessionId,
    realtime: { payload: { projectSlug: chats.get(sessionId).projectSlug } } });
}

const optionalText = { type: "string", noTrim: false, required: false };
const SESSION_INPUT = createSchema({
  sessionId: optionalText, messageId: optionalText, message: optionalText, submissionKind: optionalText, limit: optionalText, reason: optionalText
});

function standInActions() {
  const scoped = (id, execute, kind = "query") => ({
    id, version: 1, kind, channels: ["internal", "api"], surfaces: ["app"], output: null,
    input: { schema: SESSION_INPUT, mode: "create" }, extensions: { test: { projectScoped: true } }, execute
  });
  const session = (input, context) => {
    const value = chats.get(input.sessionId);
    if (!value || value.projectSlug !== context.projectSlug) throw new AppError(404, "No such session in this project.");
    return value;
  };
  return [
    { ...scoped("test.projects.list", (_input, context) => ({
      ok: true,
      projects: Object.entries(projectAccess).filter(([, members]) => members.has(context.testUser.username)).map(([slug]) => ({ slug, name: slug }))
    })), extensions: { test: { projectScoped: false } } },
    scoped("vibe64.sessions.list", (_input, context) => ({
      ok: true,
      sessions: [...chats.values()].filter(item => item.projectSlug === context.projectSlug).map(item => ({ sessionId: item.sessionId, title: `Session ${item.sessionId}` }))
    })),
    scoped("vibe64.sessions.inspect", (input, context) => {
      const value = session(input, context);
      return { ok: true, status: "open", agentSession: { turn: { id: `run-${value.turns.length}`, active: value.active, state: value.active ? "inProgress" : "completed" } } };
    }),
    scoped("vibe64.sessions.conversation-log.read", (input, context) => {
      logReads += 1;
      return { ok: true, conversationLog: structuredClone(session(input, context).turns) };
    }),
    scoped("vibe64.sessions.work.inspect", (input, context) => {
      const value = session(input, context);
      return { ok: true, unsaved: value.unsaved, operation: value.saveStatus ? { operationId: "save-1", status: value.saveStatus } : null };
    }),
    scoped("vibe64.sessions.agent-message.send", (input, context) => {
      const value = session(input, context);
      sent.push({ sessionId: input.sessionId, message: input.message, orchestrator: context.orchestrator, user: context.testUser.username });
      const turnId = `turn-${value.turns.length + 1}`;
      value.turns.push({ turnId, messages: [{ id: input.messageId, role: "user", text: input.message }] });
      value.active = true;
      setTimeout(() => {
        value.turns.at(-1).messages.push({ id: `${turnId}-reply`, role: "assistant", text: input.message.startsWith("ask")
          ? QUESTION : `Done: ${input.message}` });
        value.active = false;
        void publishSession(input.sessionId);
      }, 30);
      void publishSession(input.sessionId);
      return { ok: true, messageId: input.messageId };
    }, "command"),
    scoped("vibe64.sessions.agent-turn.interrupt", (input, context) => {
      session(input, context);
      interrupts.push(input.sessionId);
      return { ok: true };
    }, "command")
  ];
}

/** A host's rule: requestless work resolves its person afresh; a person opens only their own projects. */
function registerHostContext(catalogue) {
  catalogue.registerContextContributor({
    id: "test.host",
    async contribute({ definition, context }) {
      if (!definition?.extensions?.test) return {};
      const request = context.requestMeta?.request;
      const user = !request ? await context.resolveAssistantUser?.() : request.vibe64User;
      if (!user) throw new AppError(401, "Log in to Vibe64.");
      if (definition.extensions.test.projectScoped && !projectAccess[context.projectSlug]?.has(user.username)) {
        throw new AppError(403, "You do not have access to this project.");
      }
      return { testUser: user };
    }
  });
}

/** The host's assistant runtime: a person resolved now (refused once gone), and resolved again by every action. */
async function personActionContext(person) {
  const resolve = async () => {
    const user = people.get(person?.username || "");
    if (!user) throw new AppError(403, "The user who requested this no longer has workspace access.");
    return user;
  };
  const actor = await resolve();
  return Object.freeze({ surface: "app", channel: "internal", resolveAssistantUser: () => resolve(actor) });
}

/** The editor's signed-in browser answering on the Connected agents page. */
function asBrowser(username) {
  return { surface: "app", channel: "api", requestMeta: { request: { vibe64User: people.get(username), headers: {} } } };
}

function provider(name, { elicitation = false } = {}) {
  const saved = { authorizationUrl: null, tokens: undefined, client: undefined, verifier: "" };
  return {
    saved,
    elicitation,
    get redirectUrl() { return "http://127.0.0.1:53682/callback"; },
    get clientMetadata() {
      return { client_name: name, redirect_uris: ["http://127.0.0.1:53682/callback"], grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"], token_endpoint_auth_method: "none" };
    },
    clientInformation: () => saved.client,
    saveClientInformation(info) { saved.client = info; },
    tokens: () => saved.tokens,
    saveTokens(tokens) { saved.tokens = tokens; },
    redirectToAuthorization(url) { saved.authorizationUrl = url; },
    saveCodeVerifier(verifier) { saved.verifier = verifier; },
    codeVerifier: () => saved.verifier
  };
}

/** The person's part of the sign-in: the browser follows the authorization URL, and they approve or decline. */
async function approve(authorizationUrl, username, answer = true) {
  const redirect = await fetch(authorizationUrl, { redirect: "manual" });
  assert.equal(redirect.status, 302);
  const page = new URL(redirect.headers.get("location"), origin);
  assert.equal(page.pathname, "/app/connected-agents");
  const requestId = page.searchParams.get("request");
  const shown = await actions.execute({ actionId: ACTION_AGENT_REQUEST_READ, input: { requestId }, context: asBrowser(username) });
  assert.equal(shown.redirectHost, "127.0.0.1:53682");
  const result = await actions.execute({ actionId: ACTION_AGENT_REQUEST_ANSWER, input: { requestId, approve: answer }, context: asBrowser(username) });
  return { shown, back: new URL(result.redirectTo) };
}

async function signIn(name, username, options = {}) {
  const oauth = provider(name, options);
  const url = new URL(`${origin}/mcp`);
  const first = new Client({ name, version: "1.0.0" });
  await assert.rejects(first.connect(new StreamableHTTPClientTransport(url, { authProvider: oauth })), UnauthorizedError);
  assert.ok(oauth.saved.authorizationUrl, "the SDK client starts the OAuth sign-in from the 401");
  const { back } = await approve(oauth.saved.authorizationUrl, username);
  const transport = new StreamableHTTPClientTransport(url, { authProvider: oauth });
  await transport.finishAuth(back.searchParams.get("code"));
  const client = new Client({ name, version: "1.0.0" }, options.elicitation ? { capabilities: { elicitation: { url: {} } } } : {});
  await client.connect(new StreamableHTTPClientTransport(url, { authProvider: oauth }));
  return { client, oauth };
}

const call = async (client, name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  return { ...result, value: result.isError ? result.content[0].text : result.structuredContent };
};

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "colleague-mcp-"));
  events = createEventRuntime();
  actions = createActionCatalogue();
  registerHostContext(actions);
  const watchSources = createWatchSources();
  watchSources.register(sessionSaveWatchSource({ actions }));
  mcp = createColleagueMcp({
    actions,
    watchReading: createWatchReading({ actions, watchSources }),
    watchSources: { list: () => watchSources.list() },
    events,
    personActionContext,
    systemRoot: root,
    projectsListAction: "test.projects.list",
    projectsListScope: () => null,
    resolvePerson: async person => people.get(person?.username || "") || null,
    // The secure requests owner's API (vibe64.secure-requests): a request for the person, its page, and its outcome.
    secureRequests: {
      async create(input, { actor, context }) {
        assert.equal(context.channel, "internal");
        elicitations.push({ input, actor: actor.username });
        const id = `req-${elicitations.length}`;
        return { request: { id, state: "pending" }, path: `/app/requests/${id}` };
      },
      async waitForOutcome(id, { actor }) {
        return { id, state: "confirmed", outcome: `Saved to main for ${actor.username}.` };
      }
    },
    watchDebounceMs: 10,
    logger: silentLogger
  });
  actions.register({ contributorId: "test.sessions", domain: "test", actions: standInActions() });
  actions.register({ contributorId: "test.agents", domain: "test", actions: createMcpAccessActions({ agents: mcp.agents }) });
  chat("s1", "shop");
  chat("s9", "other");
  app = Fastify();
  registerMcpOAuthRoutes(app, { store: mcp.store, endAccess: mcp.endAccess, handleMcp: mcp.handleMcp });
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
});

after(async () => {
  try {
    await mcp?.close();
    await app?.close();
  } finally {
    if (root) await rm(root, { recursive: true, force: true });
  }
});

test("an MCP client signs in by OAuth, lists sessions, sends a message and gets the reply as a notification", { timeout: 30000 }, async t => {
  const { client } = await signIn("Claude Code", "ada");
  t.after(() => client.close());

  const tools = (await client.listTools()).tools.map(tool => tool.name);
  for (const name of ["list_projects", "list_sessions", "read_chat", "send_message", "answer_question", "stop_turn", "watch", "wait_for_events"]) {
    assert.ok(tools.includes(name), name);
  }
  assert.deepEqual((await call(client, "list_projects")).value.projects, [{ slug: "shop", name: "shop" }]);
  const sessions = (await call(client, "list_sessions", { projectSlug: "shop" })).value.sessions;
  assert.deepEqual(sessions.map(item => [item.sessionId, item.name, item.saved]), [["s1", "Session s1", false]]);

  const replies = [];
  let delivered;
  const notified = new Promise(resolve => { delivered = resolve; });
  client.setNotificationHandler(LoggingMessageNotificationSchema, notification => {
    if (notification.params.logger !== "vibe64.watch") return;
    replies.push(notification.params.data);
    delivered();
  });
  const { watch } = (await call(client, "watch", { projectSlug: "shop", sessionId: "s1", condition: "reply" })).value;
  assert.match(watch.watchId, /^w_/u);

  const sentResult = await call(client, "send_message", { projectSlug: "shop", sessionId: "s1", message: "add a cart" });
  assert.equal(sentResult.value.ok, true);
  assert.deepEqual(sent.at(-1), { sessionId: "s1", message: "add a cart", user: "ada",
    orchestrator: { client: "Claude Code", forPerson: "Ada" } });

  await notified;
  assert.equal(replies[0].type, "vibe64.watch");
  assert.equal(replies[0].watchId, watch.watchId);
  assert.equal(replies[0].reply, "Done: add a cart");
  // Nothing polls: with no change event, no reading happens.
  const reads = logReads;
  // jskit-test: fixed-wait - a window with no change event proves no timer reads the chat (a poll would)
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(logReads, reads);
  // The watch was for the next reply only.
  assert.deepEqual((await call(client, "list_watches")).value.watches, []);

  const read = (await call(client, "read_chat", { projectSlug: "shop", sessionId: "s1" })).value;
  assert.deepEqual(read.messages.map(message => [message.role, message.text]), [["user", "add a cart"], ["assistant", "Done: add a cart"]]);
  const later = (await call(client, "read_chat", { projectSlug: "shop", sessionId: "s1", since: read.cursor })).value;
  assert.deepEqual(later.messages, []);
});

test("a question is answered as the question panel answers it, and a turn is stopped", { timeout: 30000 }, async t => {
  const { client } = await signIn("Orchestrator", "ada");
  t.after(() => client.close());
  const asked = new Promise(resolve => client.setNotificationHandler(LoggingMessageNotificationSchema, n => resolve(n.params.data)));
  await call(client, "watch", { projectSlug: "shop", sessionId: "s1", condition: "question" });
  await call(client, "send_message", { projectSlug: "shop", sessionId: "s1", message: "ask me first" });
  const event = await asked;
  assert.equal(event.condition, "question");
  assert.equal(event.reply, QUESTION);

  const pending = (await call(client, "read_chat", { projectSlug: "shop", sessionId: "s1" })).value.pendingQuestions;
  assert.equal(pending.kind, "numbered");
  assert.deepEqual(pending.questions.map(question => [question.number, question.options.map(option => option.option)]),
    [[1, ["Postgres", "SQLite"]], [2, ["Yes", "No"]]]);

  const refused = await call(client, "answer_question", { projectSlug: "shop", sessionId: "s1", answers: [{ number: 1, option: "MySQL" }] });
  assert.equal(refused.isError, true);
  assert.match(refused.value, /offers Postgres, SQLite/u);

  await call(client, "answer_question", { projectSlug: "shop", sessionId: "s1",
    answers: [{ number: 1, option: "sqlite" }, { number: 2, answer: "Only for a week" }], context: "Keep it small." });
  const questions = parseNumberedQuestionPrompt(QUESTION).questions;
  assert.equal(sent.at(-1).message, `${numberedQuestionSubmissionText(questions, {
    [questions[0].name]: "SQLite", [questions[1].name]: "Only for a week" })}\n\nKeep it small.`);

  assert.equal((await call(client, "stop_turn", { projectSlug: "shop", sessionId: "s1" })).value.ok, true);
  assert.deepEqual(interrupts, ["s1"]);
});

test("a save watch and URL elicitation for a confirmation", { timeout: 30000 }, async t => {
  const { client } = await signIn("Elicitor", "ada", { elicitation: true });
  t.after(() => client.close());
  const shown = [];
  client.setRequestHandler(ElicitRequestSchema, request => {
    shown.push(request.params);
    return { action: "accept" };
  });
  const saved = new Promise(resolve => client.setNotificationHandler(LoggingMessageNotificationSchema, n => resolve(n.params.data)));
  await call(client, "watch", { projectSlug: "shop", sessionId: "s1", condition: "save" });
  chats.get("s1").saveStatus = "running";
  await publishSession("s1");
  const event = await saved;
  assert.equal(event.condition, "save");
  assert.match(event.summary, /Save is running/u);

  assert.ok((await client.listTools()).tools.some(tool => tool.name === "save_session"));
  const confirmed = await call(client, "save_session", { projectSlug: "shop", sessionId: "s1" });
  assert.deepEqual(confirmed.value, { requestId: "req-1", state: "confirmed", outcome: "Saved to main for ada." });
  assert.equal(shown[0].mode, "url");
  assert.equal(shown[0].url, `${origin}/app/requests/req-1`);
  assert.equal(shown[0].elicitationId, "req-1");
  assert.deepEqual(elicitations[0], { actor: "ada", input: { kind: "confirmation", projectSlug: "shop", purpose: "Save session s1",
    confirmation: { action: "save", sessionId: "s1" }, asker: { kind: "mcp", name: "Elicitor" } } });
  // A secret is asked for by name and destination; its value never travels through a tool.
  const asked = await call(client, "request_secret", { projectSlug: "shop", name: "STRIPE_SECRET_KEY", purpose: "Checkout tests",
    destination: "staging" });
  assert.equal(asked.value.state, "confirmed");
  assert.deepEqual(elicitations[1].input.secret, { name: "STRIPE_SECRET_KEY", destination: "staging", sessionId: "" });
  const smuggled = await call(client, "request_secret", { projectSlug: "shop", name: "STRIPE_SECRET_KEY", purpose: "Checkout tests",
    destination: "staging", value: "sk_test_123" });
  assert.equal(smuggled.isError, true);
  assert.match(smuggled.value, /never takes a secret as a tool argument/u);
  assert.equal(elicitations.length, 2, "a refused call opens no request");

  // A client without URL elicitation is told which link to open, with MCP's URL elicitation required error.
  const { client: plain } = await signIn("Plain", "ada");
  t.after(() => plain.close());
  await assert.rejects(plain.callTool({ name: "save_session", arguments: { projectSlug: "shop", sessionId: "s1" } }),
    error => error.code === ErrorCode.UrlElicitationRequired && error.data.elicitations[0].url === `${origin}/app/requests/req-3`);
});

test("refusals: no token, excluded actions, a secret argument, another project, a removed person and revoked access", { timeout: 30000 }, async t => {
  const unauthenticated = await fetch(`${origin}/mcp`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) });
  assert.equal(unauthenticated.status, 401);
  assert.equal(unauthenticated.headers.get("www-authenticate"),
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`);
  const forged = await fetch(`${origin}/mcp`, { method: "POST", headers: { authorization: "Bearer v64at_forged" } });
  assert.equal(forged.status, 401);
  assert.match(forged.headers.get("www-authenticate"), /error="invalid_token"/u);

  const { client, oauth } = await signIn("Refused", "ada");
  for (const name of ["publish", "deploy_production", "grant_access", "read_env", "billing", "change_permissions", "release"]) {
    const result = await call(client, name, { projectSlug: "shop" });
    assert.equal(result.isError, true, name);
    assert.match(result.value, /stays in the Vibe64 editor/u, name);
  }
  const secret = await call(client, "send_message", { projectSlug: "shop", sessionId: "s1", message: "use it", apiKey: "sk-123" });
  assert.match(secret.value, /never takes a secret as a tool argument/u);
  const other = await call(client, "list_sessions", { projectSlug: "other" });
  assert.equal(other.isError, true);
  assert.match(other.value, /do not have access/u);
  const otherSession = await call(client, "send_message", { projectSlug: "other", sessionId: "s9", message: "hi" });
  assert.equal(otherSession.isError, true);
  assert.equal(sent.some(item => item.sessionId === "s9"), false);

  // Revoke ends the client's access at once, and its tokens stop working.
  const listed = await actions.execute({ actionId: ACTION_AGENTS_READ, input: {}, context: asBrowser("ada") });
  const grant = listed.agents.find(agent => agent.clientName === "Refused");
  assert.ok(grant);
  assert.equal((await actions.execute({ actionId: ACTION_AGENTS_READ, input: {}, context: asBrowser("bob") })).agents.length, 0);
  assert.equal((await actions.execute({ actionId: ACTION_AGENT_REVOKE, input: { grantId: grant.grantId }, context: asBrowser("bob") })).revoked, false);
  assert.equal((await actions.execute({ actionId: ACTION_AGENT_REVOKE, input: { grantId: grant.grantId }, context: asBrowser("ada") })).revoked, true);
  await assert.rejects(client.callTool({ name: "list_projects", arguments: {} }));
  const after = await fetch(`${origin}/mcp`, { method: "POST", headers: { authorization: `Bearer ${oauth.saved.tokens.access_token}`,
    "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "x", version: "1" } } }) });
  assert.equal(after.status, 401);
  t.after(() => client.close());
});

test("a person removed from the workspace is refused on their next call", { timeout: 30000 }, async t => {
  projectAccess.shop.add("bob");
  const { client } = await signIn("Bob's agent", "bob");
  t.after(() => client.close());
  assert.equal((await call(client, "list_sessions", { projectSlug: "shop" })).isError, undefined);
  people.delete("bob");
  try {
    const result = await call(client, "list_sessions", { projectSlug: "shop" }).catch(error => ({ isError: true, value: error.message }));
    assert.equal(result.isError, true);
    assert.match(result.value, /no longer has workspace access|403/u);
  } finally {
    people.set("bob", { username: "bob", preferredName: "Bob", role: "member" });
    projectAccess.shop.delete("bob");
  }
});

test("a declined sign-in issues no code; a personal access token works until revoked", { timeout: 30000 }, async t => {
  const oauth = provider("Declined");
  const first = new Client({ name: "Declined", version: "1.0.0" });
  await assert.rejects(first.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), { authProvider: oauth })), UnauthorizedError);
  const { back } = await approve(oauth.saved.authorizationUrl, "ada", false);
  assert.equal(back.searchParams.get("error"), "access_denied");
  assert.equal(back.searchParams.get("code"), null);

  const created = await actions.execute({ actionId: ACTION_AGENT_TOKEN_CREATE, input: { name: "CI agent" }, context: asBrowser("ada") });
  assert.match(created.token, /^v64pat_/u);
  const client = new Client({ name: "CI agent", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${created.token}` } }
  }));
  t.after(() => client.close());
  assert.deepEqual((await call(client, "list_projects")).value.projects, [{ slug: "shop", name: "shop" }]);
  const stored = await readFile(mcp.store.file, "utf8");
  assert.equal(stored.includes(created.token), false, "only the token's hash is kept");
  assert.equal((await stat(mcp.store.file)).mode & 0o777, 0o600);
  await actions.execute({ actionId: ACTION_AGENT_TOKEN_REVOKE, input: { tokenId: created.tokenId }, context: asBrowser("ada") });
  await assert.rejects(client.callTool({ name: "list_projects", arguments: {} }));
});
