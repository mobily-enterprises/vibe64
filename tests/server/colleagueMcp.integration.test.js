import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after, before } from "node:test";
import Fastify from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { ElicitationCompleteNotificationSchema, ElicitRequestSchema, ErrorCode, LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { AppError, createEventRuntime } from "@jskit-ai/kernel/server/runtime";
import { createSchema } from "@jskit-ai/kernel/shared/validators";
import { numberedQuestionSubmissionText, parseNumberedQuestionPrompt } from "@jskit-ai/assistant-core/shared/conversation";
import { createWatchSources } from "../../packages/vibe64-colleague/src/server/watchSources.js";
import { createWatchReading } from "../../packages/vibe64-colleague/src/server/watchReading.js";
import { sessionSaveWatchSource } from "../../packages/vibe64-colleague/src/server/sessionSaveWatch.js";
import { createColleagueMcp } from "../../packages/vibe64-colleague/src/server/mcp/colleagueMcp.js";
import { secureRequestWatchSource } from "../../packages/vibe64-colleague/src/server/secureRequestWatch.js";
import { createEnvScopes } from "../../packages/vibe64-terminals/src/server/envScopes.js";
import { NO_PRODUCTION_ENVIRONMENT } from "../../packages/vibe64-terminals/src/server/productionEnvironment.js";
import { createSecureRequestsService } from "../../packages/vibe64-terminals/src/server/secureRequests/secureRequestsService.js";
import { createSecureRequestsActions } from "../../packages/vibe64-terminals/src/server/secureRequests/secureRequestsActions.js";
import { createSecureRequestTools } from "../../packages/vibe64-terminals/src/server/secureRequests/secureRequestTools.js";
import { nestedActionExecutor } from "../../packages/vibe64-terminals/src/server/secureRequests/SecureRequestsFeature.js";
import { registerMcpOAuthRoutes } from "../../packages/vibe64-colleague/src/server/mcp/mcpOAuth.js";
import { mainConversationRequestContext } from "../../packages/vibe64-sessions/src/server/mainConversationAuthority.js";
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
// over the application's actions, a watch's reply delivered as a notification on the open stream, and Save and secrets
// through the real secure requests service, answered by the person as its page answers. The session layer is a
// stand-in chat that answers each message and publishes the session's change event, as the editor does, and the
// host's Staging Env is a stand-in store; the host's access rule is a stand-in for a host's context contributor:
// requestless work resolves its person afresh through the context's resolver (as a host's assistant runtime does), and
// a person opens only their projects.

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
let secureRequests;
let clock = Date.parse("2026-12-05T10:00:00.000Z");
const saves = [];
const staging = new Map();
const ELICIT_TIMEOUT_MS = 1500;
const workReads = { total: 0, inFlight: 0, most: 0 };
// Everything a model, a client, a log or a listener could see: searched for a secret's value.
const seen = { traffic: [], events: [], logs: [] };
const recording = level => (...args) => { seen.logs.push(`${level} ${JSON.stringify(args)}`); };
const logger = { trace: recording("trace"), debug: recording("debug"), info: recording("info"), warn: recording("warn"),
  error: recording("error"), fatal: recording("fatal"), child() { return logger; } };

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
  sessionId: optionalText, messageId: optionalText, message: optionalText, submissionKind: optionalText, limit: optionalText, reason: optionalText,
  // A stopped plan's Retry (continue) or Fix it (fix), as the real send's input (inputSchemas.js) takes it.
  passAction: optionalText, projectSlug: optionalText, destinationReview: { type: "object", additionalProperties: true, required: false }
});
const DESTINATION = Object.freeze({ mode: "github", repository: "example/shop", branch: "main" });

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
      return { ok: true, status: "open", planChecking: value.planChecking === true, ...(value.planStopped ? { planStopped: value.planStopped } : {}),
        ...(value.route ? { metadata: { assistant_routing_request: JSON.stringify(value.route) } } : {}),
        agentSession: { turn: { id: `run-${value.turns.length}`, active: value.active, state: value.active ? "inProgress" : "completed" } } };
    }),
    scoped("vibe64.sessions.conversation-log.read", (input, context) => {
      logReads += 1;
      return { ok: true, conversationLog: structuredClone(session(input, context).turns) };
    }),
    scoped("vibe64.sessions.work.inspect", async (input, context) => {
      const value = session(input, context);
      workReads.total += 1;
      workReads.inFlight += 1;
      workReads.most = Math.max(workReads.most, workReads.inFlight);
      // Yields once, as a real inspection's Git read does, so the readings a list starts together overlap.
      await new Promise(resolve => setImmediate(resolve));
      workReads.inFlight -= 1;
      return { ok: true, unsaved: value.unsaved, changes: "2 changed files", destination: { ...DESTINATION, sessionId: value.sessionId },
        operation: value.saveStatus ? { operationId: "save-1", status: value.saveStatus } : null };
    }),
    scoped("vibe64.sessions.agent-message.send", async (input, context) => {
      const value = session(input, context);
      // As the router admits it (assistantRoutingAdmission.js): a "send" while a turn runs is refused, and a message
      // without a kind joins the running turn. A stopped plan's Retry or Fix it joins the running turn too, the plan
      // building again; a plan that builds refuses them.
      if (input.passAction && value.planBuilding) {
        throw new AppError(409, "The plan is building: Retry goes on once it stops.", { code: "vibe64_assistant_routing_plan_running" });
      }
      if (value.active && input.submissionKind === "send" && !input.passAction) {
        throw new AppError(409, "The assistant started another turn. Review it before sending.", { code: "vibe64_assistant_routing_turn_started" });
      }
      if (input.passAction) value.planBuilding = true;
      // As the Main chat send does, its own steps act through the context the send carries (mainConversationRequestContext).
      await actions.execute({ actionId: "vibe64.sessions.inspect", input: { sessionId: input.sessionId },
        context: { ...mainConversationRequestContext(context), projectSlug: context.projectSlug } });
      sent.push({ sessionId: input.sessionId, message: input.message, orchestrator: context.orchestrator, user: context.testUser.username,
        ...(input.passAction ? { passAction: input.passAction, submissionKind: input.submissionKind } : {}) });
      if (value.active) {
        value.turns.at(-1).messages.push({ id: input.messageId, role: "user", text: input.message });
        return { ok: true, messageId: input.messageId, delivered: true };
      }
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
    scoped("vibe64.sessions.work.save", (input, context) => {
      session(input, context);
      saves.push({ sessionId: input.sessionId, by: context.testUser.username, destinationReview: input.destinationReview });
      return { ok: true, saveCommit: "abc123" };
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
      // As a host's contributor resolves it: the operation's person (authenticatedVibe64User reads it).
      return { testUser: user, vibe64Action: Object.freeze({ user, project: null }) };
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

/** fetch, keeping every MCP request and response body the client sends and reads, its SSE stream included. */
async function recordingFetch(url, init = {}) {
  if (typeof init.body === "string") seen.traffic.push(init.body);
  const response = await fetch(url, init);
  if (!response.body) return response;
  const [kept, read] = response.body.tee();
  void new Response(read).text().then(text => seen.traffic.push(text), () => {});
  return new Response(kept, { status: response.status, statusText: response.statusText, headers: response.headers });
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
  await client.connect(new StreamableHTTPClientTransport(url, { authProvider: oauth, ...(options.record ? { fetch: recordingFetch } : {}) }));
  return { client, oauth };
}

const call = async (client, name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  return { ...result, value: result.isError ? result.content[0].text : result.structuredContent };
};

before(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "colleague-mcp-"));
  events = createEventRuntime();
  events.register({ id: "test.seen", handle: event => { seen.events.push(JSON.stringify(event)); } });
  actions = createActionCatalogue();
  registerHostContext(actions);
  // The real secure requests service, with the host's Staging Env as a store the workspace owner alone writes.
  secureRequests = createSecureRequestsService({
    envScopes: createEnvScopes({
      project: { readEnv: async () => ({ ok: true, env: { records: [] } }), saveEnvUserValues: async () => ({ ok: true }) },
      stagingEnvironmentProvider: Object.freeze({
        isUserValueRecord: () => true,
        readRecords: async () => ({ ok: true, records: [] }),
        removeVariable: async () => ({ ok: true }),
        async setVariable(input) {
          if (input.actor?.role !== "owner") return { ok: false, code: "vibe64_owner_required", error: "Only the workspace owner can change Staging Env values." };
          staging.set(input.key, { value: input.value, secret: input.secret, by: input.actor.username });
          return { ok: true };
        },
        readStagingStatus: async () => ({ ok: true }),
        readStagingValues: async () => ({ ok: true }),
        openStagingSsh: async () => ({ ok: true })
      }),
      productionEnvironmentProvider: NO_PRODUCTION_ENVIRONMENT
    }),
    secretQuestions: {},
    executeAction: nestedActionExecutor(actions),
    publish: event => events.publish(event),
    inProject: (_slug, operation) => operation(),
    now: () => clock
  });
  const watchSources = createWatchSources();
  watchSources.register(sessionSaveWatchSource({ actions }));
  watchSources.register(secureRequestWatchSource({ actions }));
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
    secureRequests,
    watchDebounceMs: 10,
    // A client that never answers a link's elicitation is waited for this long (the SDK's own 60 s in the editor).
    elicitTimeoutMs: ELICIT_TIMEOUT_MS,
    logger
  });
  actions.register({ contributorId: "test.sessions", domain: "test", actions: standInActions() });
  actions.register({ contributorId: "test.agents", domain: "test", actions: createMcpAccessActions({ agents: mcp.agents }) });
  // The secure requests' own operations, read under the host's rule: each needs its person.
  actions.register({ contributorId: "test.secure-requests", domain: "test", actions: createSecureRequestsActions({
    secureRequestTools: createSecureRequestTools(secureRequests)
  }).map(definition => ({ ...definition, extensions: { ...definition.extensions, test: { projectScoped: false } } })) });
  chat("s1", "shop");
  chat("s9", "other");
  app = Fastify();
  registerMcpOAuthRoutes(app, { store: mcp.store, endAccess: mcp.endAccess, handleMcp: mcp.handleMcp });
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
});

after(async () => {
  try {
    secureRequests?.close();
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
  for (const name of ["list_projects", "list_sessions", "read_chat", "send_message", "answer_question", "stop_turn", "retry_plan", "watch", "wait_for_events"]) {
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

// Release 24: every MCP send failed. Idle, a step of the send lost the person ("Log in to Vibe64."); while
// the AI worked, it was refused ("The assistant started another turn").
test("send_message reaches the session's AI as the person alone, with no browser request: idle it starts a turn, while the AI works it joins the running turn, and an unsigned call is refused", { timeout: 30000 }, async t => {
  const { client } = await signIn("Orchestrator", "ada");
  t.after(() => client.close());
  const value = chat("mcp-send", "shop");
  const before = sent.length;

  const idle = await call(client, "send_message", { projectSlug: "shop", sessionId: "mcp-send", message: "add a cart" });
  assert.notEqual(idle.isError, true, JSON.stringify(idle.value));
  assert.deepEqual(sent.at(-1), { sessionId: "mcp-send", message: "add a cart", user: "ada",
    orchestrator: { client: "Orchestrator", forPerson: "Ada" } });
  assert.equal(value.turns.length, 1);

  // The AI works on its turn: the next message joins it.
  value.turns.at(-1).messages.splice(1);
  value.active = true;
  const working = await call(client, "send_message", { projectSlug: "shop", sessionId: "mcp-send", message: "also a wishlist" });
  assert.notEqual(working.isError, true, JSON.stringify(working.value));
  assert.equal(value.turns.length, 1, "no turn of its own while one runs");
  assert.deepEqual(value.turns[0].messages.map(message => message.text), ["add a cart", "also a wishlist"]);
  value.active = false;

  const unsigned = await fetch(`${origin}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "send_message",
      arguments: { projectSlug: "shop", sessionId: "mcp-send", message: "unsigned" } } }) });
  assert.equal(unsigned.status, 401);
  assert.equal(sent.length, before + 2, "the unsigned call sent nothing");
});

// A person who opens the address in a browser read raw JSON (release 24).
test("the MCP address opened in a browser shows what it is and how to connect Claude Code; an agent keeps the 401 and its JSON", { timeout: 30000 }, async () => {
  const challenge = `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`;
  const page = await fetch(`${origin}/mcp`, { headers: { accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" } });
  assert.equal(page.status, 401);
  assert.equal(page.headers.get("www-authenticate"), challenge);
  assert.match(page.headers.get("content-type"), /^text\/html/u);
  const body = await page.text();
  assert.ok(body.includes("This is your workspace's address for AI agents, not a page to open."), body);
  assert.ok(body.includes(`run <code>claude mcp add --transport http --scope user vibe64 ${origin}/mcp</code>, then type <code>/mcp</code>, ` +
    "choose <strong>vibe64</strong>, then\n<strong>Authenticate</strong>."), body);
  assert.match(body, /<a href="https:\/\/github\.com\/mobily-enterprises\/vibe64\/blob\/main\/docs\/colleague-usage\/drive-vibe64-from-another-agent\.md#connect-claude-code">Connect an agent<\/a>/u);

  const agent = await fetch(`${origin}/mcp`, { headers: { accept: "text/event-stream" } });
  assert.equal(agent.status, 401);
  assert.equal(agent.headers.get("www-authenticate"), challenge);
  assert.deepEqual(await agent.json(), { error: "unauthorized", error_description: "Sign in to Vibe64 through MCP's OAuth." });
  const tokened = await fetch(`${origin}/mcp`, { headers: { accept: "text/html", authorization: "Bearer v64at_forged" } });
  assert.equal(tokened.status, 401);
  assert.match(tokened.headers.get("www-authenticate"), /error="invalid_token"/u);
  assert.equal((await tokened.json()).error, "invalid_token");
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

/**
 * The person's part of a secure request: they open its page (the elicitation's link) and answer as the request's
 * route answers, through the service, signed in as themselves.
 */
function answerOnPage(client, username, answer) {
  const asked = [];
  client.setRequestHandler(ElicitRequestSchema, request => {
    asked.push(request.params);
    const requestId = new URL(request.params.url).pathname.split("/").pop();
    setImmediate(() => void answer(requestId, username));
    return { action: "accept" };
  });
  return asked;
}

const answerAs = (decision, value) => (requestId, username) => secureRequests.answer(requestId, { decision, ...(value ? { value } : {}) },
  { actor: people.get(username), projectSlug: "shop", context: asBrowser(username) });

test("a save watch, and Save runs only on the person's Confirm: Decline and expiry do nothing", { timeout: 30000 }, async t => {
  const { client } = await signIn("Elicitor", "ada", { elicitation: true });
  t.after(() => client.close());
  const saved = new Promise(resolve => client.setNotificationHandler(LoggingMessageNotificationSchema, n => resolve(n.params.data)));
  await call(client, "watch", { projectSlug: "shop", sessionId: "s1", condition: "save" });
  chats.get("s1").saveStatus = "running";
  await publishSession("s1");
  const event = await saved;
  assert.equal(event.condition, "save");
  assert.match(event.summary, /Save is running/u);

  const asked = answerOnPage(client, "ada", answerAs("confirm"));
  const confirmed = await call(client, "save_session", { projectSlug: "shop", sessionId: "s1" });
  assert.equal(confirmed.value.state, "confirmed");
  assert.equal(confirmed.value.outcome, "Saved 2 changed files to example/shop, branch main.");
  assert.equal(asked[0].mode, "url");
  assert.equal(asked[0].url, `${origin}/app/requests/${confirmed.value.requestId}`);
  assert.equal(asked[0].elicitationId, confirmed.value.requestId);
  assert.deepEqual(saves, [{ sessionId: "s1", by: "ada", destinationReview: { ...DESTINATION, sessionId: "s1" } }]);
  const { request } = await secureRequests.read(confirmed.value.requestId, { actor: people.get("ada") });
  assert.deepEqual(request.asker, { kind: "mcp", name: "Elicitor" });

  answerOnPage(client, "ada", answerAs("decline"));
  const declined = await call(client, "save_session", { projectSlug: "shop", sessionId: "s1" });
  assert.equal(declined.value.state, "declined");
  assert.equal(saves.length, 1, "a declined Save saves nothing");

  // Nobody answers: once its time is up the request ends as expired, and nothing is saved.
  answerOnPage(client, "ada", async (requestId, username) => {
    clock += 16 * 60 * 1000;
    await secureRequests.read(requestId, { actor: people.get(username) });
  });
  const expired = await call(client, "save_session", { projectSlug: "shop", sessionId: "s1" });
  assert.equal(expired.value.state, "expired");
  assert.equal(saves.length, 1, "an expired Save saves nothing");

  // A client without URL elicitation is told which page to open, with MCP's URL elicitation required error; the
  // outcome reaches it through the secure-request watch source.
  const { client: plain } = await signIn("Plain", "ada");
  t.after(() => plain.close());
  let link = "";
  await assert.rejects(plain.callTool({ name: "save_session", arguments: { projectSlug: "shop", sessionId: "s1" } }), error => {
    link = error.data?.elicitations?.[0]?.url || "";
    return error.code === ErrorCode.UrlElicitationRequired && link.startsWith(`${origin}/app/requests/`);
  });
  const requestId = link.split("/").pop();
  const answered = new Promise(resolve => plain.setNotificationHandler(LoggingMessageNotificationSchema, n => resolve(n.params.data)));
  assert.ok((await call(plain, "list_watch_sources")).value.sources.some(source => source.source === "secure-request"));
  await call(plain, "watch", { projectSlug: "shop", source: "secure-request", input: { requestId }, condition: "answered" });
  await answerAs("confirm")(requestId, "ada");
  const outcome = await answered;
  assert.equal(outcome.source, "secure-request");
  assert.match(outcome.summary, /^Saved 2 changed files/u);
  assert.equal(saves.length, 2);
});

test("a Staging secret through URL elicitation: its value reaches Staging Env alone, never a tool, log, chat or event", { timeout: 30000 }, async t => {
  const SENTINEL = "s3ntinel-mcp-4f1d9c-staging-value";
  const { client } = await signIn("Secret asker", "ada", { elicitation: true, record: true });
  t.after(() => client.close());
  client.setNotificationHandler(LoggingMessageNotificationSchema, n => { seen.traffic.push(JSON.stringify(n)); });
  const asked = answerOnPage(client, "ada", answerAs("give", SENTINEL));
  const set = await call(client, "request_secret", { projectSlug: "shop", name: "STRIPE_SECRET_KEY", purpose: "Checkout tests",
    destination: "staging" });
  assert.deepEqual(set.value, { requestId: set.value.requestId, state: "set", outcome: "STRIPE_SECRET_KEY is set in Staging Env." });
  assert.equal(asked[0].url, `${origin}/app/requests/${set.value.requestId}`);
  assert.deepEqual(staging.get("STRIPE_SECRET_KEY"), { value: SENTINEL, secret: true, by: "ada" });

  // A value given as an argument is refused, by name, and opens no request.
  const pending = (await secureRequests.listPending({ actor: people.get("ada") })).requests.length;
  const smuggled = await call(client, "request_secret", { projectSlug: "shop", name: "STRIPE_SECRET_KEY", purpose: "Checkout tests",
    destination: "staging", value: "s3ntinel-smuggled" });
  assert.equal(smuggled.isError, true);
  assert.match(smuggled.value, /never taken as a tool argument, so nothing was done with value/u);
  assert.equal((await secureRequests.listPending({ actor: people.get("ada") })).requests.length, pending);

  // Nowhere a model, a client, a log, a listener, a chat or the editor's agent records could hold it.
  await new Promise(resolve => setImmediate(resolve));
  const places = {
    traffic: seen.traffic.join("\n"),
    events: seen.events.join("\n"),
    logs: seen.logs.join("\n"),
    chats: JSON.stringify([...chats.values()]),
    agents: await readFile(mcp.store.file, "utf8")
  };
  assert.ok(places.traffic.includes("STRIPE_SECRET_KEY is set in Staging Env."), "the client's traffic was recorded");
  for (const [place, text] of Object.entries(places)) assert.equal(text.includes(SENTINEL), false, `the value appears in ${place}`);
});

// 6 Dec 2026: request_secret failed twice in a row with only "Vibe64 could not complete this" when the
// orchestrator's client, which declares URL elicitation, did not answer the link's elicitation within the SDK's 60 s
// ("MCP error -32001: Request timed out"), though the request was made and waited on its page. A client that doesn't
// show the link in time gets the link to give the person, and the request is answered there as any other; when the
// person answers later, the agent is told (a watch of the request) and can read its state by id.
test("a client that doesn't answer the link's elicitation in time is given the link, the request waits on its page, and a late answer reaches the agent", { timeout: 30000 }, async t => {
  const { client } = await signIn("Silent asker", "ada", { elicitation: true });
  t.after(() => client.close());
  client.setRequestHandler(ElicitRequestSchema, () => new Promise(() => {}));
  const asked = await call(client, "request_secret", { projectSlug: "shop", name: "MAIL_PASSWORD", purpose: "Outgoing mail",
    destination: "staging" });
  assert.equal(asked.isError, undefined, asked.value);
  const link = `${origin}/app/requests/${asked.value.requestId}`;
  assert.deepEqual(asked.value, {
    requestId: asked.value.requestId,
    state: "pending",
    url: link,
    outcome: `Silent asker didn't show the person the link within 1.5 s, so the request waits on its page until it expires: give the person ${link}. `
      + "Its outcome: watch it (source secure-request, input requestId) or read_request."
  });
  const { requests } = await secureRequests.listPending({ actor: people.get("ada") });
  assert.ok(requests.some(request => request.id === asked.value.requestId), "the request waits for its person");
  const pending = await call(client, "read_request", { requestId: asked.value.requestId });
  assert.deepEqual(pending.value, { requestId: asked.value.requestId, state: "pending", outcome: "Waiting for the person." });

  // The person answers while the agent watches: it is told, and the request reads set; its client, still showing the
  // link, is told the elicitation is complete (notifications/elicitation/complete), so it stops waiting for the page.
  const completed = new Promise(resolve => client.setNotificationHandler(ElicitationCompleteNotificationSchema, n => resolve(n.params)));
  const told = new Promise(resolve => client.setNotificationHandler(LoggingMessageNotificationSchema, n => resolve(n.params.data)));
  await call(client, "watch", { projectSlug: "shop", source: "secure-request", input: { requestId: asked.value.requestId }, condition: "answered" });
  await answerAs("give", "s3ntinel-late-answer")(asked.value.requestId, "ada");
  const event = await told;
  assert.deepEqual([event.source, event.summary], ["secure-request", "MAIL_PASSWORD is set in Staging Env."]);
  assert.deepEqual(await completed, { elicitationId: asked.value.requestId });
  assert.deepEqual((await call(client, "read_request", { requestId: asked.value.requestId })).value,
    { requestId: asked.value.requestId, state: "set", outcome: "MAIL_PASSWORD is set in Staging Env." });
  assert.deepEqual(staging.get("MAIL_PASSWORD"), { value: "s3ntinel-late-answer", secret: true, by: "ada" });
  // Another person's request is not theirs to read.
  const { client: bob } = await signIn("Bob's agent", "bob");
  t.after(async () => {
    await bob.close();
    // Bob's grant goes with this test: the files' tests share the agents' store.
    const { agents } = await actions.execute({ actionId: ACTION_AGENTS_READ, input: {}, context: asBrowser("bob") });
    for (const agent of agents) {
      await actions.execute({ actionId: ACTION_AGENT_REVOKE, input: { grantId: agent.grantId }, context: asBrowser("bob") });
    }
  });
  const other = await call(bob, "read_request", { requestId: asked.value.requestId });
  assert.equal(other.isError, true);
  assert.match(other.value, /another person/u);
});

// A client that keeps the link's elicitation open until the out-of-band step is done (MCP 2025-11-25: the server sends
// notifications/elicitation/complete with the elicitation's id), as a person's client that shows the link and waits
// does: the person's answer on the page completes it, the client answers accept, and the tool answers set, with no
// time running out on either side. Before, the server sent completion only after the client's accept, and each waited
// for the other until the person skipped the client's wait.
test("a client that waits for the page to be done is told it is complete, and the tool answers set", { timeout: 30000 }, async t => {
  const { client } = await signIn("Waiting asker", "ada", { elicitation: true });
  t.after(() => client.close());
  const completions = [];
  let complete = () => {};
  client.setNotificationHandler(ElicitationCompleteNotificationSchema, n => {
    completions.push(n.params.elicitationId);
    complete(n.params.elicitationId);
  });
  client.setRequestHandler(ElicitRequestSchema, request => {
    const requestId = new URL(request.params.url).pathname.split("/").pop();
    assert.equal(request.params.elicitationId, requestId);
    const done = new Promise(resolve => { complete = id => { if (id === requestId) resolve(); }; });
    setImmediate(() => void answerAs("give", "s3ntinel-waited-for")(requestId, "ada"));
    return done.then(() => ({ action: "accept" }));
  });
  const started = Date.now();
  const set = await call(client, "request_secret", { projectSlug: "shop", name: "SMTP_TOKEN", purpose: "Outgoing mail",
    destination: "staging" });
  assert.deepEqual(set.value, { requestId: set.value.requestId, state: "set", outcome: "SMTP_TOKEN is set in Staging Env." });
  assert.ok(Date.now() - started < ELICIT_TIMEOUT_MS, "no wait ran out");
  assert.deepEqual(completions, [set.value.requestId], "told once");
  assert.deepEqual(staging.get("SMTP_TOKEN"), { value: "s3ntinel-waited-for", secret: true, by: "ada" });
});

// A tool that fails says why, so the next failure explains itself.
test("a tool that fails says why in its error", { timeout: 30000 }, async t => {
  const { client } = await signIn("Broken client", "ada", { elicitation: true });
  t.after(() => client.close());
  client.setRequestHandler(ElicitRequestSchema, () => {
    throw new Error("the client's link prompt crashed");
  });
  const failed = await call(client, "request_secret", { projectSlug: "shop", name: "MAIL_PASSWORD", purpose: "Outgoing mail",
    destination: "staging" });
  assert.equal(failed.isError, true);
  assert.match(failed.value, /^Vibe64 could not complete this: .*the client's link prompt crashed.*\. Try again; if it keeps failing, tell the person\.$/u);
});

test("list_sessions reads a few sessions at a time, with 3 sessions and with 30", { timeout: 30000 }, async t => {
  projectAccess.small = new Set(["ada"]);
  projectAccess.big = new Set(["ada"]);
  for (let index = 0; index < 3; index += 1) chat(`small-${index}`, "small");
  for (let index = 0; index < 30; index += 1) chat(`big-${index}`, "big");
  t.after(() => {
    delete projectAccess.small;
    delete projectAccess.big;
    for (const [sessionId, value] of chats) if (["small", "big"].includes(value.projectSlug)) chats.delete(sessionId);
  });
  const { client } = await signIn("Lister", "ada");
  t.after(() => client.close());
  for (const [projectSlug, count, most] of [["small", 3, 3], ["big", 30, 4]]) {
    Object.assign(workReads, { total: 0, inFlight: 0, most: 0 });
    const listed = (await call(client, "list_sessions", { projectSlug })).value.sessions;
    assert.equal(listed.length, count);
    assert.equal(workReads.total, count, "one work reading per session");
    assert.equal(workReads.most, most, `at most ${most} sessions read at once`);
  }
});

test("a session whose plan's full test suite runs is in the background state, keeps its question and reads background", { timeout: 30000 }, async t => {
  projectAccess.suite = new Set(["ada"]);
  const checking = chat("suite-checking", "suite");
  checking.planChecking = true;
  // The host runs the check under the plan's own request, which stays working with no AI turn.
  checking.route = { schemaVersion: 8, status: "working", delivery: "accepted", stage: "implementation" };
  const asking = chat("suite-asking", "suite");
  asking.planChecking = true;
  // Its AI's turn ended asking the person (which payment provider?): the request ended, and their answer goes on.
  asking.route = { schemaVersion: 8, status: "complete", delivery: "accepted", stage: "implementation", awaitingAnswer: true };
  const working = chat("suite-working", "suite");
  working.planChecking = true;
  working.active = true;
  chat("suite-idle", "suite");
  t.after(() => {
    delete projectAccess.suite;
    for (const [sessionId, value] of chats) if (value.projectSlug === "suite") chats.delete(sessionId);
  });
  const { client } = await signIn("Suite watcher", "ada");
  t.after(() => client.close());
  const listed = (await call(client, "list_sessions", { projectSlug: "suite" })).value.sessions;
  assert.deepEqual(listed.map(item => [item.sessionId, item.state, item.needsUser]), [
    ["suite-checking", "background", undefined],
    ["suite-asking", "background", true],
    ["suite-working", "working", undefined],
    ["suite-idle", "finished", undefined]
  ]);
  const background = (await call(client, "read_chat", { projectSlug: "suite", sessionId: "suite-checking" })).value;
  assert.equal(background.working, false);
  assert.equal(background.background, true);
  const idle = (await call(client, "read_chat", { projectSlug: "suite", sessionId: "suite-idle" })).value;
  assert.equal(idle.background, false);
  const description = (await client.listTools()).tools.find(tool => tool.name === "list_sessions").description;
  assert.match(description, /background \(waiting on background commands, such as the plan's full test suite\)/u);
});

// 9 Dec 2026: a session whose plan stopped at its final check, waiting for Retry or Fix it, was listed "finished" with no
// needsUser, as its request had ended. A Stopped plan waits for the person, with the stop's line as what it waits for,
// and why where no AI says it: a final check's stop is explained in the AI's report turn's reply, in the chat.
test("a session whose plan is Stopped is waiting for the person, with why it stopped, in list_sessions and read_chat", { timeout: 30000 }, async t => {
  projectAccess.stops = new Set(["ada"]);
  const refused = chat("stops-not-run", "stops");
  refused.route = { schemaVersion: 8, status: "complete", delivery: "accepted", stage: "implementation" };
  refused.planStopped = { reason: "check-not-run", summary: "the final check couldn't run",
    message: "The plan's final check couldn't run (jskit check): the test machine refused the check." };
  const failed = chat("stops-failed", "stops");
  failed.planStopped = { reason: "check-failed", summary: "unit tests failed", message: "unit tests (npm test) exited 1" };
  const stalled = chat("stops-stalled", "stops");
  stalled.planStopped = { reason: "stalled", summary: "2 turns without progress", message: "Two turns reported no progress: the tests need a database." };
  // An AI turn answering the person's message runs beside the stopped plan: the session is working.
  const answering = chat("stops-answering", "stops");
  answering.planStopped = stalled.planStopped;
  answering.active = true;
  chat("stops-done", "stops");
  t.after(() => {
    delete projectAccess.stops;
    for (const [sessionId, value] of chats) if (value.projectSlug === "stops") chats.delete(sessionId);
  });
  const { client } = await signIn("Stop watcher", "ada");
  t.after(() => client.close());
  const listed = (await call(client, "list_sessions", { projectSlug: "stops" })).value.sessions;
  assert.deepEqual(listed.map(item => [item.sessionId, item.state, item.needsUser, item.waitsFor]), [
    ["stops-not-run", "waiting-for-person", true, "Plan stopped: the final check couldn't run"],
    ["stops-failed", "waiting-for-person", true, "Plan stopped: unit tests failed"],
    ["stops-stalled", "waiting-for-person", true, "Plan stopped: 2 turns without progress. Two turns reported no progress: the tests need a database."],
    ["stops-answering", "working", true, "Plan stopped: 2 turns without progress. Two turns reported no progress: the tests need a database."],
    ["stops-done", "finished", undefined, undefined]
  ]);
  const read = (await call(client, "read_chat", { projectSlug: "stops", sessionId: "stops-not-run" })).value;
  assert.deepEqual([read.working, read.needsUser, read.waitsFor], [false, true, listed[0].waitsFor]);
  const done = (await call(client, "read_chat", { projectSlug: "stops", sessionId: "stops-done" })).value;
  assert.deepEqual([done.needsUser, done.waitsFor], [undefined, undefined]);
  const description = (await client.listTools()).tools.find(tool => tool.name === "list_sessions").description;
  assert.match(description, /waitsFor/u);
});

// 14 Dec 2026: a session whose plan's AI waited on another session's commit was listed waiting-for-person, needsUser, with
// "the AI needs your answer", and no question pending. A plan waiting for something outside the chat says what, in the
// AI's words, and doesn't need the person: the session is idle until the next message it receives carries the plan on.
test("a session whose plan waits for something outside the chat is idle, with what it waits for, and doesn't need the person", { timeout: 30000 }, async t => {
  projectAccess.waits = new Set(["ada"]);
  const committed = chat("waits-commit", "waits");
  committed.route = { schemaVersion: 8, status: "complete", delivery: "accepted", stage: "implementation" };
  committed.planStopped = { reason: "wait", summary: "the shop session to commit its recordings",
    message: "Nothing is needed from the person: items 6 and 12 wait on the shop session." };
  const deployed = chat("waits-deploy", "waits");
  deployed.planStopped = { reason: "wait", summary: "the staging deploy to finish", message: "Item 2 is checked once it is deployed." };
  const asked = chat("waits-question", "waits");
  asked.planStopped = { reason: "question", summary: "the AI needs your answer: reply, then press Retry",
    message: "The AI needs your answer: reply in chat, then press Retry to carry the plan on." };
  t.after(() => {
    delete projectAccess.waits;
    for (const [sessionId, value] of chats) if (value.projectSlug === "waits") chats.delete(sessionId);
  });
  const { client } = await signIn("Wait watcher", "ada");
  t.after(() => client.close());
  const listed = (await call(client, "list_sessions", { projectSlug: "waits" })).value.sessions;
  assert.deepEqual(listed.map(item => [item.sessionId, item.state, item.needsUser, item.waitsFor]), [
    ["waits-commit", "idle", undefined, "Waiting for: the shop session to commit its recordings"],
    ["waits-deploy", "idle", undefined, "Waiting for: the staging deploy to finish"],
    ["waits-question", "waiting-for-person", true, "Plan stopped: the AI needs your answer: reply, then press Retry"]
  ]);
  const read = (await call(client, "read_chat", { projectSlug: "waits", sessionId: "waits-commit" })).value;
  assert.deepEqual([read.working, read.needsUser, read.waitsFor], [false, undefined, listed[0].waitsFor]);
  const description = (await client.listTools()).tools.find(tool => tool.name === "list_sessions").description;
  assert.match(description, /idle \(its plan waits for something outside the chat, which waitsFor names/u);
});

test("a stopped plan's Retry and Fix it are pressed as their buttons press them, and the router's refusal says why", { timeout: 30000 }, async t => {
  projectAccess.retries = new Set(["ada"]);
  const failed = chat("retries-failed", "retries");
  failed.planStopped = { reason: "check-failed", summary: "unit tests failed", message: "unit tests (npm test) exited 1" };
  const stalled = chat("retries-stalled", "retries");
  stalled.planStopped = { reason: "stalled", summary: "2 turns without progress", message: "the tests need a database" };
  // The person's message after the plan stopped: its turn runs.
  const answering = chat("retries-answering", "retries");
  answering.planStopped = failed.planStopped;
  answering.active = true;
  answering.turns.push({ turnId: "turn-1", messages: [{ id: "continue-1", role: "user", text: "Continue!" }] });
  t.after(() => {
    delete projectAccess.retries;
    for (const [sessionId, value] of chats) if (value.projectSlug === "retries") chats.delete(sessionId);
  });
  const { client } = await signIn("Retry presser", "ada");
  t.after(() => client.close());

  assert.equal((await call(client, "retry_plan", { projectSlug: "retries", sessionId: "retries-failed" })).value.ok, true);
  assert.deepEqual(sent.at(-1), { sessionId: "retries-failed", message: "Resume the plan where it stopped.", user: "ada",
    orchestrator: { client: "Retry presser", forPerson: "Ada" }, passAction: "continue", submissionKind: "send" });
  // Retry started the plan's turn: a second press while the plan builds is refused, as the router refuses it.
  assert.match((await call(client, "retry_plan", { projectSlug: "retries", sessionId: "retries-failed" })).value,
    /The plan is building: Retry goes on once it stops\./u);
  assert.equal((await call(client, "retry_plan", { projectSlug: "retries", sessionId: "retries-stalled", action: "fix" })).value.ok, true);
  assert.deepEqual(sent.at(-1), { sessionId: "retries-stalled", message: "Fix what stopped the plan.", user: "ada",
    orchestrator: { client: "Retry presser", forPerson: "Ada" }, passAction: "fix", submissionKind: "send" });

  // A stopped plan whose chat's AI works (the person's message after the stop): Retry joins that turn, as the button does,
  // and starts no turn of its own.
  const joined = await call(client, "retry_plan", { projectSlug: "retries", sessionId: "retries-answering" });
  assert.equal(joined.value.ok, true);
  assert.deepEqual(sent.at(-1), { sessionId: "retries-answering", message: "Resume the plan where it stopped.", user: "ada",
    orchestrator: { client: "Retry presser", forPerson: "Ada" }, passAction: "continue", submissionKind: "send" });
  assert.deepEqual(answering.turns.map(({ messages }) => messages.map(({ text }) => text)), [["Continue!", "Resume the plan where it stopped."]]);
  const description = (await client.listTools()).tools.find(tool => tool.name === "retry_plan").description;
  assert.match(description, /While the chat's AI works on a turn that builds work, it joins that turn/u);
  assert.doesNotMatch(description, /AI is working, refuses it/u);

  const before = sent.length;
  const unknown = await call(client, "retry_plan", { projectSlug: "retries", sessionId: "retries-failed", action: "restart" });
  assert.equal(unknown.isError, true);
  const elsewhere = await call(client, "retry_plan", { projectSlug: "other", sessionId: "retries-failed" });
  assert.equal(elsewhere.isError, true);
  assert.equal(sent.length, before, "a refused press sends nothing");
  // The turns the presses started end before the chats go.
  for (const value of [failed, stalled]) while (value.active) await new Promise(resolve => setTimeout(resolve, 10));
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
  assert.match(secret.value, /never taken as a tool argument, so nothing was done with apiKey/u);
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
