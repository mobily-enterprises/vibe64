import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createServiceToolCatalog } from "@jskit-ai/assistant-core/server";
import { createVibe64ActionPolicy, registerVibe64ActionContext } from "@local/vibe64-core/server/actionContext";
import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { flushSessionTimeline } from "@local/vibe64-core/server/sessionTimeline";
import { readSessionTimeline } from "@local/vibe64-core/server/sessionTimelineCli";
import { removeSessionTempFolder, sessionSecretsPath } from "@local/vibe64-runtime/server/sessionTempFolder";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { SECRET_QUESTIONS_METADATA, readSecretQuestions } from "@local/vibe64-terminals/shared/secretQuestions";
import { SECURE_REQUEST_CHANGED_EVENT, SECURE_REQUEST_LIMITS, secretArgumentRefusal } from "@local/vibe64-terminals/shared/secureRequests";
import { createEnvScopes } from "../../packages/vibe64-terminals/src/server/envScopes.js";
import { NO_PRODUCTION_ENVIRONMENT } from "../../packages/vibe64-terminals/src/server/productionEnvironment.js";
import { createSecretQuestionsService } from "../../packages/vibe64-terminals/src/server/secretQuestions/secretQuestionsService.js";
import { createSecretQuestionsActions } from "../../packages/vibe64-terminals/src/server/secretQuestions/secretQuestionsActions.js";
import { registerSecretQuestionsRoutes } from "../../packages/vibe64-terminals/src/server/secretQuestions/registerSecretQuestionsRoutes.js";
import { createSecureRequestsActions } from "../../packages/vibe64-terminals/src/server/secureRequests/secureRequestsActions.js";
import { createSecureRequestsService } from "../../packages/vibe64-terminals/src/server/secureRequests/secureRequestsService.js";
import { createSecureRequestTools } from "../../packages/vibe64-terminals/src/server/secureRequests/secureRequestTools.js";
import { registerSecureRequestsRoutes } from "../../packages/vibe64-terminals/src/server/secureRequests/registerSecureRequestsRoutes.js";
import { secureRequestWatchSource } from "../../packages/vibe64-colleague/src/server/secureRequestWatch.js";
import { createMcpTools } from "../../packages/vibe64-colleague/src/server/mcp/mcpTools.js";
import { testRouteApp } from "./vibe64RouteTestHelpers.js";

// Secure requests end to end on real session records and real action routes: Colleague asks with its tools, the person
// answers on the request's routes as the signed-in person, each secret goes to its destination's own write and the
// asker reads only the outcome, and every refusal changes nothing. The value is a sentinel searched for in every place
// a model, a chat, a history or a log could hold it.

const SESSION = "2026-12-05_10-00-00";
const SLUG = "shop";
const OWNER = Object.freeze({ uid: 1, username: "olga", role: "owner" });
const ADA = Object.freeze({ uid: 7, username: "ada", role: "member" });
const START = Date.parse("2026-12-05T10:00:00.000Z");
const SENTINEL = "s3ntinel-0d5c7a2e-secure-request-value";

/** A host's Staging Env or Production Env as a host's providers may write them: the workspace owner alone changes them. */
function ownerOnlyStore(label) {
  const values = new Map();
  const calls = [];
  const write = async (input) => {
    calls.push(Object.keys(input).sort());
    if (input.actor?.role !== "owner") {
      return { ok: false, code: "vibe64_owner_required", error: `Only the workspace owner can change ${label} values.` };
    }
    values.set(input.key, { value: input.value, secret: input.secret, services: input.services });
    return { ok: true };
  };
  return {
    values, calls,
    provider: Object.freeze({
      isUserValueRecord: () => true,
      readRecords: async () => ({ ok: true, records: [] }),
      removeVariable: async () => ({ ok: true }),
      setVariable: write,
      savePersonSecret: (input) => write({ ...input, secret: true, services: null }),
      readStagingStatus: async () => ({ ok: true }),
      readStagingValues: async () => ({ ok: true }),
      openStagingSsh: async () => ({ ok: true })
    })
  };
}

async function fixture(t, { production = true, developmentWrite = null } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-secure-"));
  const runtimeRoot = path.join(root, "runtime");
  const source = path.join(root, "sessions", "active", SESSION, "source");
  t.after(async () => {
    await removeSessionTempFolder(source);
    await rm(root, { recursive: true, force: true });
    await rmdir(path.dirname(sessionSecretsPath(source))).catch((error) => {
      if (!["ENOENT", "ENOTEMPTY"].includes(error.code)) throw error;
    });
  });
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: runtimeRoot });
  await mkdir(source, { recursive: true });
  await store.createSession({ sessionId: SESSION, runtimeKind: "genesis", metadata: {
    source_kind: "session_clone", source_path: source, source_path_authority: "managed_session_source"
  } });
  let clock = START;
  const now = () => clock;
  const logs = [];
  const published = [];
  const notes = [];
  const developmentWrites = [];
  const staging = ownerOnlyStore("Staging Env");
  const productionStore = ownerOnlyStore("Production Env");
  const inProject = (slug, operation) => runWithProjectRequestContext({ slug, projectRuntimeRoot: runtimeRoot }, operation);
  const secretQuestions = createSecretQuestionsService({
    project: { createRuntimeWithoutSource: async () => ({ store }) },
    now,
    publishSessionChanged: async () => null,
    noteMainChat: async (...args) => { notes.push(args); return { ok: true }; }
  });
  const project = {
    readEnv: async () => ({ ok: true, env: { records: [] } }),
    saveEnvUserValues: developmentWrite ?? (async (input) => { developmentWrites.push(input); return { ok: true }; })
  };

  const projectsRoot = path.join(root, "projects");
  await mkdir(path.join(projectsRoot, SLUG), { recursive: true });
  await mkdir(path.join(projectsRoot, "other"), { recursive: true });
  const projectContext = {
    projectsRoot,
    currentPracticeProjectScope: () => null,
    readWorkspaceProject: async ({ slug }) => ({ project: { path: path.join(projectsRoot, slug), projectRuntimeRoot: runtimeRoot }, projectsRoot })
  };
  const record = (level) => (...args) => { logs.push(`${level} ${JSON.stringify(args)}`); };
  const logger = { trace: record("trace"), debug: record("debug"), info: record("info"), warn: record("warn"), error: record("error"),
    fatal: record("fatal"), child() { return logger; } };
  const actions = createActionCatalogue({ logger, policy: createVibe64ActionPolicy({ localhostCheckBypassed: true }) });
  const secureRequests = createSecureRequestsService({
    envScopes: createEnvScopes({
      project,
      stagingEnvironmentProvider: staging.provider,
      productionEnvironmentProvider: production ? productionStore.provider : NO_PRODUCTION_ENVIRONMENT
    }),
    secretQuestions,
    publish: async (event) => { published.push(event); },
    inProject,
    now
  });
  t.after(() => secureRequests.close());
  actions.register({ contributorId: "secret-questions", domain: "vibe64-secret-questions", actions: createSecretQuestionsActions({ secretQuestions }) });
  const definitions = createSecureRequestsActions({ secureRequestTools: createSecureRequestTools(secureRequests) });
  actions.register({ contributorId: "secure-requests", domain: "vibe64-secure-requests", actions: definitions });
  registerVibe64ActionContext(actions, { projectContext, resolveUser: async ({ request }) => request?.vibe64User || null, authorizeProject: async () => {} });

  const app = testRouteApp();
  registerSecureRequestsRoutes(app.http, { localhostCheckBypassed: true, projectContext });
  registerSecretQuestionsRoutes(app.http, { localhostCheckBypassed: true, projectContext });
  const server = Fastify({ logger: { level: "trace", stream: { write: (line) => { logs.push(line); } } } });
  t.after(() => server.close());
  server.decorateRequest("executeAction", function executeAction({ actionId, input }) {
    return actions.execute({ actionId, input, context: { channel: "api", surface: "app", requestMeta: { request: this } } });
  });
  const people = { olga: OWNER, ada: ADA };
  server.addHook("preHandler", async (request) => { request.vibe64User = people[request.headers["x-person"] || "olga"]; });
  server.setErrorHandler((error, _request, reply) => reply.code(error.statusCode || error.status || 500).send({ code: error.code, message: error.message }));
  for (const route of app.registeredRoutes) server.route({ method: route.method, url: route.path, handler: route.handler });

  const as = (person) => ({ "x-person": person });
  // Colleague runs its tools as automation, for the person whose turn it is.
  const tool = (actionId, input, person = OWNER) => actions.execute({ actionId, input: { projectSlug: SLUG, ...input },
    context: { channel: "automation", surface: "app", requestMeta: { request: { vibe64User: person } } } });
  // A workspace operation names no project.
  const query = (actionId, input, person = OWNER) => actions.execute({ actionId, input,
    context: { channel: "automation", surface: "app", requestMeta: { request: { vibe64User: person } } } });
  return {
    root, store, source, secretQuestions, secureRequests, actions, definitions, logs, published, notes, developmentWrites,
    staging, production: productionStore, tool, query,
    advance: (ms) => { clock += ms; },
    read: (id, person = "olga") => server.inject({ method: "GET", url: `/api/vibe64/secure-requests/${id}`, headers: as(person) }),
    list: (person = "olga") => server.inject({ method: "GET", url: "/api/vibe64/secure-requests?asker=colleague", headers: as(person) }),
    answer: (id, payload, { person = "olga", slug = SLUG } = {}) => server.inject({ method: "POST",
      url: `/api/app/${slug}/vibe64/secure-requests/${id}/answer`, headers: as(person), payload }),
    giveOnSessionCard: (name, value) => server.inject({ method: "POST", url: `/api/app/${SLUG}/vibe64/sessions/${SESSION}/secrets/${name}`,
      headers: as("olga"), payload: { value } }),
    questions: async () => readSecretQuestions(await store.readMetadataValue(SESSION, SECRET_QUESTIONS_METADATA)),
    watch: (requestId, person = OWNER) => secureRequestWatchSource({ actions }).read({ projectSlug: SLUG, requestId },
      { channel: "automation", surface: "app", requestMeta: { request: { vibe64User: person } } })
  };
}

const body = (reply) => JSON.parse(reply.body);

test("Colleague asks for a Staging Env secret; the value goes from the person's answer to Staging Env alone, and Colleague hears only the outcome", async (t) => {
  const f = await fixture(t);
  const asked = await f.tool("vibe64.secure-requests.secret.request", { name: "STRIPE_SECRET_KEY", purpose: "Stripe's test key, for checkout",
    destination: "staging" });
  assert.equal(asked.ok, true);
  assert.equal(asked.path, `/app/requests/${asked.requestId}`);
  assert.match(asked.text, /^The person now sees a card asking for STRIPE_SECRET_KEY \(for Staging Env\) in your chat/u);
  assert.deepEqual(asked.request.secret, { name: "STRIPE_SECRET_KEY", destination: "staging", sessionId: "" });
  assert.equal(asked.request.state, "pending");
  assert.equal(asked.request.expiresAt, new Date(START + SECURE_REQUEST_LIMITS.defaultTtlMs).toISOString());
  assert.deepEqual(await f.watch(asked.requestId), { fingerprint: "pending", summary: "Waiting for the person.", conditionsMet: [] });

  // The person's card lists it; their page reads it.
  const listed = body(await f.list());
  assert.deepEqual(listed.requests.map(({ id }) => id), [asked.requestId]);
  const page = body(await f.read(asked.requestId));
  assert.equal(page.request.purpose, "Stripe's test key, for checkout");
  assert.deepEqual(page.request.asker, { kind: "colleague", name: "Colleague" });

  const given = await f.answer(asked.requestId, { decision: "give", value: SENTINEL });
  assert.equal(given.statusCode, 200, given.body);
  assert.equal(body(given).request.state, "set");
  assert.equal(body(given).request.outcome, "STRIPE_SECRET_KEY is set in Staging Env.");
  // Staging Env's own write, as the person, marked secret.
  assert.deepEqual(f.staging.values.get("STRIPE_SECRET_KEY"), { value: SENTINEL, secret: true, services: undefined });
  assert.deepEqual(f.staging.calls, [["actor", "key", "projectSlug", "secret", "value"]]);
  const watched = await f.watch(asked.requestId);
  assert.deepEqual(watched, { fingerprint: "set", summary: "STRIPE_SECRET_KEY is set in Staging Env.", conditionsMet: ["answered"] });
  const outcome = await f.query("vibe64.secure-requests.read", { requestId: asked.requestId });
  assert.equal(outcome.request.state, "set");
  assert.deepEqual(body(await f.list()).requests, [], "an answered request leaves the card");
  await flushSessionTimeline();

  // Every place a model, a chat, a history or a log could hold the value: none does.
  const files = (await readdir(f.root, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
    .map((entry) => path.join(entry.parentPath, entry.name));
  const places = {
    "what Colleague's tools returned": JSON.stringify([asked, outcome]),
    "what Colleague's watch read": JSON.stringify(watched),
    "the person's answers": given.body + JSON.stringify(page),
    "realtime events": JSON.stringify(f.published),
    logs: f.logs.join("\n"),
    "session timeline": JSON.stringify(await readSessionTimeline(path.join(f.root, "runtime"), SESSION)),
    "the session AI's notes": JSON.stringify(f.notes),
    files: (await Promise.all(files.map((file) => readFile(file, "utf8")))).join("\n")
  };
  assert.ok(f.logs.some((line) => line.includes("/secure-requests/")), "the logs searched hold the requests");
  for (const [place, text] of Object.entries(places)) assert.equal(text.includes(SENTINEL), false, `the value reached ${place}`);
  // Each change reached the person's own clients only, naming the request and its state.
  assert.deepEqual(f.published.map(({ realtime }) => [realtime.audience, realtime.event, realtime.payload.state]), [
    ["actor_user", SECURE_REQUEST_CHANGED_EVENT, "pending"],
    ["actor_user", SECURE_REQUEST_CHANGED_EVENT, "set"]
  ]);
  assert.deepEqual(f.published[1].realtime.payload, { actorId: "1", requestId: asked.requestId, projectSlug: SLUG, state: "set" });
});

test("a secret goes to Development Env, Production secrets or the session AI's file through each one's own write", async (t) => {
  const f = await fixture(t);
  const ask = (name, destination, extra = {}) => f.tool("vibe64.secure-requests.secret.request",
    { name, purpose: `The ${name} the app needs`, destination, ...extra });

  const development = await ask("MAIL_PASSWORD", "development");
  assert.equal((await f.answer(development.requestId, { decision: "give", value: `${SENTINEL}-dev` })).statusCode, 200);
  assert.deepEqual(f.developmentWrites, [{ environment: "dev", sessionId: "", values: { MAIL_PASSWORD: { secret: true, value: `${SENTINEL}-dev` } } }]);

  const production = await ask("STRIPE_LIVE_KEY", "production");
  const produced = body(await f.answer(production.requestId, { decision: "give", value: `${SENTINEL}-prod` }));
  assert.equal(produced.request.outcome, "STRIPE_LIVE_KEY is set in Production secrets.");
  assert.deepEqual(f.production.values.get("STRIPE_LIVE_KEY"), { value: `${SENTINEL}-prod`, secret: true, services: null });
  // The host's Production card's own write, as the person: no session, no services of an agent's.
  assert.deepEqual(f.production.calls, [["actor", "key", "projectSlug", "secret", "services", "value"]]);

  // The session AI's private file: today's secret question, its card included, either card answering it.
  const session = await ask("TEST_ACCOUNT_PASSWORD", "session", { sessionId: SESSION });
  assert.deepEqual((await f.questions()).map(({ name, state, askedBy }) => [name, state, askedBy]), [["TEST_ACCOUNT_PASSWORD", "asked", "colleague"]]);
  const sessionGiven = body(await f.answer(session.requestId, { decision: "give", value: `${SENTINEL}-session` }));
  assert.equal(sessionGiven.request.state, "set");
  assert.equal(await readFile(path.join(sessionSecretsPath(f.source), "TEST_ACCOUNT_PASSWORD"), "utf8"), `${SENTINEL}-session`);
  assert.equal((await f.questions())[0].state, "given");
  assert.match(f.notes[0][1].message, /^The person gave the private value TEST_ACCOUNT_PASSWORD\. It is in the file /u);

  const onCard = await ask("SMTP_TOKEN", "session", { sessionId: SESSION });
  const waited = f.secureRequests.waitForOutcome(onCard.requestId, { actor: OWNER });
  assert.equal((await f.giveOnSessionCard("SMTP_TOKEN", `${SENTINEL}-card`)).statusCode, 200);
  await f.secureRequests.followSession(SESSION);
  assert.equal((await waited).request.state, "set", "the session's own card answers the request too");
  const used = await f.answer(onCard.requestId, { decision: "give", value: "another" });
  assert.equal(used.statusCode, 409);
  assert.equal(body(used).code, "vibe64_secure_request_used");
});

// MCP's ask waits for the person's answer with the tool call's signal: a call cancelled before or while it waits ends the
// wait at once, with the request as it is, which still ends for the person's answer.
test("a wait for a request's outcome returns the request as it is when its signal aborts, one aborted before the wait included", async (t) => {
  const f = await fixture(t);
  const asked = await f.tool("vibe64.secure-requests.secret.request",
    { name: "MAIL_PASSWORD", purpose: "The MAIL_PASSWORD the app needs", destination: "development" });
  const already = await f.secureRequests.waitForOutcome(asked.requestId, { actor: OWNER, signal: AbortSignal.abort() });
  assert.equal(already.request.state, "pending");
  const controller = new AbortController();
  const waiting = f.secureRequests.waitForOutcome(asked.requestId, { actor: OWNER, signal: controller.signal });
  controller.abort();
  assert.equal((await waiting).request.state, "pending");
  const answered = body(await f.answer(asked.requestId, { decision: "give", value: `${SENTINEL}-dev` }));
  assert.equal(answered.request.state, "set");
});

// Expiry ends a request, and its asker hears it. An answer in flight when the expiry timer fires holds the expiry back;
// when that answer then fails, the request still ends expired by itself, without another read to sweep it.
test("a request whose answer is in flight when its expiry timer fires ends expired once that answer fails, and its asker hears it", async (t) => {
  let writing;
  const started = new Promise((resolve) => { writing = resolve; });
  let fail;
  const failed = new Promise((_resolve, reject) => { fail = reject; });
  const f = await fixture(t, { developmentWrite: () => { writing(); return failed; } });
  // The request's own expiry timer, ticked by the test; the fixture's teardown runs on the real timers.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let request;
  let waited;
  let answering;
  try {
    ({ request } = await f.secureRequests.create({ kind: "secret", projectSlug: SLUG, purpose: "The MAIL_PASSWORD the app needs",
      asker: { kind: "colleague" }, secret: { name: "MAIL_PASSWORD", destination: "development" } }, { actor: OWNER }));
    waited = f.secureRequests.waitForOutcome(request.id, { actor: OWNER });
    answering = f.secureRequests.answer(request.id, { decision: "give", value: SENTINEL }, { actor: OWNER, projectSlug: SLUG });
    await started;
    // The request's time runs out and its timer fires while the value is being written.
    f.advance(SECURE_REQUEST_LIMITS.defaultTtlMs + 10);
    t.mock.timers.tick(SECURE_REQUEST_LIMITS.defaultTtlMs + 10);
  } finally {
    t.mock.timers.reset();
  }
  fail(Object.assign(new Error("Development Env could not be saved: the disk is full."), { code: "ENOSPC" }));
  await assert.rejects(answering, { code: "ENOSPC" });
  const outcome = await Promise.race([waited, new Promise((resolve) => { setImmediate(() => resolve({ request: { state: "still waiting" } })); })]);
  assert.equal(outcome.request.state, "expired", "the asker's wait hears the expiry");
  assert.deepEqual(f.published.map(({ realtime }) => realtime.payload.state), ["pending", "expired"]);
});

// A decline writes nothing, so a session that no longer takes answers (closed or archived) doesn't keep its request up.
test("the person declines a session's secret after the session is archived: the request ends declined and leaves their list", async (t) => {
  const f = await fixture(t);
  const asked = await f.tool("vibe64.secure-requests.secret.request",
    { name: "TEST_ACCOUNT_PASSWORD", purpose: "The test account's password", destination: "session", sessionId: SESSION });
  await f.store.writeStatus(SESSION, "archived");
  const declined = await f.answer(asked.requestId, { decision: "decline" });
  assert.equal(declined.statusCode, 200, declined.body);
  assert.equal(body(declined).request.state, "declined");
  assert.equal(body(declined).request.outcome, "The person declined TEST_ACCOUNT_PASSWORD.");
  assert.deepEqual(await f.watch(asked.requestId),
    { fingerprint: "declined", summary: "The person declined TEST_ACCOUNT_PASSWORD.", conditionsMet: ["answered"] });
  assert.deepEqual(body(await f.list()).requests, []);
});

// The owner, 22 Dec 2026: Save is the person's own act, done by their typed yes to the session's Save question in its
// chat (personActs.js) or by the Save button. Colleague asks for no Save, in-app or over MCP: a secure request is a secret.
test("Colleague asks for no Save: no tool asks for one in-app or over MCP, and a confirmation request is refused", async (t) => {
  const f = await fixture(t);
  const inApp = createServiceToolCatalog(f.actions, { maxDirectTools: 100 }).resolveToolSet({ channel: "automation", surface: "app" })
    .tools.map(({ actionId }) => actionId || "").filter((id) => /confirm|save/iu.test(id));
  // The MCP door's list and a refused name need none of its other owners.
  const mcp = createMcpTools({ secureRequests: f.secureRequests });
  const overMcp = mcp.list().map(({ name }) => name).filter((name) => /confirm|save/iu.test(name));
  // Asked as the MCP door asked for a Save until then, with the person's action context: refused by its kind.
  const context = { channel: "automation", surface: "app", requestMeta: { request: { vibe64User: OWNER } } };
  const confirmation = await f.secureRequests.create({ kind: "confirmation", projectSlug: SLUG, purpose: "Save the checkout work",
    asker: { kind: "mcp", name: "Claude Code" }, confirmation: { action: "save", sessionId: SESSION } }, { actor: OWNER, context })
    .then(({ request }) => `made, ${request.state}`, (error) => error.code);
  assert.deepEqual({ inApp, overMcp, confirmation }, { inApp: [], overMcp: [], confirmation: "vibe64_secure_request_invalid" });
  // An agent that still calls save_session is told where the person saves, and nothing is asked.
  const refused = await mcp.callTool("save_session", { projectSlug: SLUG, sessionId: SESSION }, {});
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /^Save is the person's own: .*answer the session's Save question in its chat, or press Save/u);
  assert.deepEqual((await f.secureRequests.listPending({ actor: OWNER })).requests, []);
});

test("refused: another person, a used or expired request, another project, a destination the person can't write, a destination this Vibe64 lacks", async (t) => {
  const f = await fixture(t, { production: false });
  const asked = await f.tool("vibe64.secure-requests.secret.request", { name: "API_TOKEN", purpose: "The API's token", destination: "staging" });

  // Another person opens or answers it: refused, before anything about it is said.
  for (const reply of [await f.read(asked.requestId, "ada"), await f.answer(asked.requestId, { decision: "give", value: SENTINEL }, { person: "ada" })]) {
    assert.equal(reply.statusCode, 403, reply.body);
    assert.equal(body(reply).code, "vibe64_secure_request_other_person");
  }
  assert.deepEqual(body(await f.list("ada")).requests, []);
  // Its project is the request's own.
  assert.equal((await f.answer(asked.requestId, { decision: "give", value: SENTINEL }, { slug: "other" })).statusCode, 404);
  // An empty value, and a decision a secret doesn't take.
  assert.equal(body(await f.answer(asked.requestId, { decision: "give", value: " " })).code, "vibe64_secret_question_value_required");
  assert.equal((await f.answer(asked.requestId, { decision: "confirm" })).statusCode, 400);
  assert.equal(f.staging.values.size, 0);
  assert.equal(body(await f.read(asked.requestId)).request.state, "pending", "a refusal leaves it waiting");

  // A member asked for Staging Env, which only the workspace owner changes: the destination's own refusal ends it.
  const member = await f.tool("vibe64.secure-requests.secret.request", { name: "API_TOKEN", purpose: "The API's token", destination: "staging" }, ADA);
  const refused = body(await f.answer(member.requestId, { decision: "give", value: SENTINEL }, { person: "ada" }));
  assert.equal(refused.request.state, "refused");
  assert.equal(refused.request.outcome, "Only the workspace owner can change Staging Env values.");
  assert.equal(f.staging.values.size, 0);
  assert.equal((await f.answer(member.requestId, { decision: "give", value: SENTINEL }, { person: "ada" })).statusCode, 409);

  // Expired: refused, and nothing written.
  f.advance(SECURE_REQUEST_LIMITS.defaultTtlMs + 1);
  const late = await f.answer(asked.requestId, { decision: "give", value: SENTINEL });
  assert.equal(late.statusCode, 410);
  assert.equal(f.staging.values.size, 0);
  // Kept an hour after it ended, then gone.
  f.advance(SECURE_REQUEST_LIMITS.keptAfterEndMs + 1);
  assert.equal((await f.read(asked.requestId)).statusCode, 404);

  // No Production here, a name outside Env's rule, a session secret without its session: refused at the ask.
  await assert.rejects(f.tool("vibe64.secure-requests.secret.request", { name: "LIVE_KEY", purpose: "x", destination: "production" }),
    { code: "vibe64_secure_request_destination_unavailable" });
  await assert.rejects(f.tool("vibe64.secure-requests.secret.request", { name: "1BAD", purpose: "x", destination: "staging" }),
    { code: "vibe64_secret_question_name_invalid" });
  await assert.rejects(f.tool("vibe64.secure-requests.secret.request", { name: "KEY", purpose: "x", destination: "session" }),
    { code: "vibe64_secure_request_session_required" });
  for (const line of f.logs) assert.equal(line.includes(SENTINEL), false, "a refusal never logs the value");
});

test("Colleague has the one asking tool and reads outcomes; answering and listing are the person's, never a tool", (t) => {
  const definitions = createSecureRequestsActions({ secureRequestTools: {} });
  const tools = Object.fromEntries(definitions.map((action) => [action.id, action.extensions.assistant]));
  assert.match(tools["vibe64.secure-requests.secret.request"].description, /^Ask the person, on a secure card in your chat/u);
  assert.match(tools["vibe64.secure-requests.read"].description, /never holds a value/u);
  assert.equal(tools["vibe64.secure-requests.answer"].exclude, true, "no assistant ever answers or handles a value");
  assert.equal(tools["vibe64.secure-requests.pending.list"].exclude, true);
  t.diagnostic(`${definitions.length} actions`);
  // Colleague's catalogue offers a tool only with an output schema: the secret ask, the read and the session's own ask are offered.
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: true }) });
  actions.register({ contributorId: "secure-requests", domain: "vibe64-secure-requests", actions: definitions });
  actions.register({ contributorId: "secret-questions", domain: "vibe64-secret-questions", actions: createSecretQuestionsActions({ secretQuestions: {} }) });
  const offered = createServiceToolCatalog(actions, { maxDirectTools: 100 }).resolveToolSet({ channel: "automation", surface: "app" })
    .tools.map(({ actionId }) => actionId).filter(Boolean).sort();
  assert.deepEqual(offered, ["vibe64.secure-requests.read", "vibe64.secure-requests.secret.request", "vibe64.sessions.secret.ask"]);
  // An MCP tool given a secret value as an argument refuses it by name, naming the request flow, never the value.
  const refusal = secretArgumentRefusal(["STRIPE_SECRET_KEY"]);
  assert.deepEqual(Object.keys(refusal), ["ok", "code", "error"]);
  assert.equal(refusal.code, "vibe64_secret_argument_refused");
  assert.match(refusal.error, /^A secret value is never taken as a tool argument, so nothing was done with STRIPE_SECRET_KEY\. Make a secure request/u);
});
