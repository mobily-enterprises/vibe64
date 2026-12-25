import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { createVibe64ActionPolicy, registerVibe64ActionContext } from "@local/vibe64-core/server/actionContext";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { PROBLEM_CONSENTS_METADATA, PROBLEM_CONSENT_LIMITS, readProblemConsents } from "@local/vibe64-terminals/shared/problemConsents";
import { createReporter } from "../../packages/vibe64-terminals/src/server/problemReport/ProblemReportFeature.js";
import {
  ACTION_ALLOW_PROBLEM_CONSENT,
  ACTION_DISMISS_PROBLEM_CONSENT,
  createProblemReportActions
} from "../../packages/vibe64-terminals/src/server/problemReport/problemReportActions.js";
import { createProblemConsentsService } from "../../packages/vibe64-terminals/src/server/problemReport/problemConsentsService.js";
import { registerProblemReportRoutes } from "../../packages/vibe64-terminals/src/server/problemReport/registerProblemReportRoutes.js";
import { testRouteApp } from "./vibe64RouteTestHelpers.js";

// A host may answer a raised problem with a question for the person (such as leave for its support staff to read the
// project for 14 days to diagnose it). The session shows it at once as a card in its chat, through a reload, about the
// problem's reference and the host's link for it, until the signed-in person answers: Allow tells the host and shows
// its words or its refusal; Not now puts it away and tells the host nothing.
// Only the person answers it, never an AI. A host that takes no answers asks nothing.

const SESSION = "2026-12-01_10-00-00";
const SLUG = "shop";
const ADA = Object.freeze({ uid: 7, username: "ada", role: "member" });
// Signed in, but the project's authorizer refuses them.
const OUTSIDER = Object.freeze({ uid: 8, username: "outsider", role: "member" });
// The fake host words its question and answer as a hosting service does, naming itself as the reader.
const QUESTION = "Your AI raised ticket PR-1 to Vibe64. Let Vibe64 read shop for 14 days to diagnose it?";
const ALLOWED = "Vibe64 may read shop, without changing anything, until 15 December 2026. Withdraw it in Management → Tickets.";
const LINK = "https://help.example.test/requests/PR-1";
const AT = Date.parse("2026-12-01T10:00:00.000Z");

function consentHost({ refuse = null } = {}) {
  const answers = [];
  return {
    answers,
    async contribute() { return {}; },
    async delivery() { return null; },
    async deliver() { return { reference: "" }; },
    async answerConsent(request) {
      answers.push(request);
      if (refuse) throw refuse;
      return { message: ALLOWED };
    }
  };
}

async function fixture(t, { host = consentHost() } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-problem-consents-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storeFor = () => createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state", "projects", SLUG) });
  const store = storeFor();
  await store.createSession({ sessionId: SESSION, runtimeKind: "genesis" });
  const events = [];
  let clock = AT;
  const serviceOver = (sessionStore) => createProblemConsentsService({
    project: { createRuntimeWithoutSource: async () => ({ store: sessionStore }) },
    host,
    reporter: createReporter(true),
    publishSessionChanged: async (...args) => { events.push(args); },
    now: () => clock
  });
  const consents = serviceOver(store);

  const projectsRoot = path.join(root, "projects");
  await mkdir(path.join(projectsRoot, SLUG), { recursive: true });
  const projectContext = {
    projectsRoot,
    currentPracticeProjectScope: () => null,
    readWorkspaceProject: async ({ slug }) => ({ project: { path: path.join(projectsRoot, slug) }, projectsRoot })
  };
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: true }) });
  const definitions = createProblemReportActions({ problemReports: {}, problemConsents: consents });
  actions.register({ contributorId: "problem-reports", domain: "vibe64-problem-reports", actions: definitions });
  registerVibe64ActionContext(actions, {
    projectContext,
    resolveUser: async ({ request }) => request?.vibe64User || null,
    authorizeProject: async ({ user }) => {
      if (user?.username === OUTSIDER.username) throw Object.assign(new Error("No access to this project."), { statusCode: 403, code: "vibe64_project_forbidden" });
    }
  });
  const app = testRouteApp();
  registerProblemReportRoutes(app.http, { localhostCheckBypassed: true, projectContext });
  const server = Fastify();
  t.after(() => server.close());
  server.decorateRequest("executeAction", function executeAction({ actionId, input }) {
    return actions.execute({ actionId, input, context: { channel: "api", surface: "app", requestMeta: { request: this } } });
  });
  let person = ADA;
  server.addHook("preHandler", async (request) => { request.vibe64User = person; });
  server.setErrorHandler((error, _request, reply) => reply.code(error.statusCode || error.status || 500).send({ code: error.code, error: error.message }));
  for (const route of app.registeredRoutes) server.route({ method: route.method, url: route.path, handler: route.handler });
  const answer = (consentId, how, payload = {}) => server.inject({ method: "POST",
    url: `/api/app/${SLUG}/vibe64/sessions/${SESSION}/problem-consents/${encodeURIComponent(consentId)}/${how}`, payload });
  return {
    answer, consents, definitions, events, host, serviceOver, store, storeFor,
    advance(ms) { clock += ms; },
    signIn(next) { person = next; },
    cards: async () => readProblemConsents(await store.readMetadataValue(SESSION, PROBLEM_CONSENTS_METADATA))
  };
}

test("the host's question is the session's card until the signed-in person answers: Allow tells the host and shows its words, Not now tells it nothing", async (t) => {
  const f = await fixture(t);
  const card = await f.consents.ask(SESSION, { id: "access-14d", question: QUESTION, reference: "PR-1", link: LINK });
  assert.deepEqual(card, { id: "access-14d", question: QUESTION, reference: "PR-1", link: LINK, askedAt: "2026-12-01T10:00:00.000Z" });
  assert.deepEqual(await f.cards(), [card]);
  // The session list and page carry it in the session's metadata, and it shows at once.
  const [summary] = await f.store.listSessionSummaries();
  assert.deepEqual(readProblemConsents(summary.metadata), [card]);
  assert.deepEqual(f.events.map(([sessionId, change]) => [sessionId, change.reason, change.payload.clientRefresh.includeList]),
    [[SESSION, "problem-consents-changed", true]]);
  // Pages only: no AI ever answers one.
  for (const action of f.definitions.filter(({ id }) => [ACTION_ALLOW_PROBLEM_CONSENT, ACTION_DISMISS_PROBLEM_CONSENT].includes(id))) {
    assert.equal(action.extensions.assistant.exclude, true, action.id);
  }

  // A new service, as after a restart, shows the same card.
  assert.deepEqual(readProblemConsents(await f.storeFor().readMetadataValue(SESSION, PROBLEM_CONSENTS_METADATA)), [card]);

  // Allow is the signed-in person's, whoever the body names.
  const allowed = await f.answer("access-14d", "allow", { vibe64User: { username: "mallory" } });
  assert.equal(allowed.statusCode, 200, allowed.body);
  assert.deepEqual(allowed.json(), { ok: true, sessionId: SESSION, consentId: "access-14d", message: ALLOWED });
  assert.deepEqual(f.host.answers, [{ consentId: "access-14d", allow: true, actor: ADA }]);
  assert.deepEqual(await f.cards(), []);
  assert.equal(await f.store.readMetadataValue(SESSION, PROBLEM_CONSENTS_METADATA), "", "no card, no metadata");

  // Not now puts it away; the host is told nothing.
  await f.consents.ask(SESSION, { id: "logs-7d", question: "Read this project's logs for 7 days?", reference: "PR-2" });
  const notNow = await f.answer("logs-7d", "dismiss");
  assert.equal(notNow.statusCode, 200, notNow.body);
  assert.deepEqual(notNow.json(), { ok: true, sessionId: SESSION, consentId: "logs-7d" });
  assert.equal(f.host.answers.length, 1);
  assert.deepEqual(await f.cards(), []);

  // A card that is gone, or never was, is refused; nobody signed in is refused before anything is read.
  const gone = await f.answer("access-14d", "allow");
  assert.deepEqual([gone.statusCode, gone.json().code], [404, "vibe64_problem_consent_missing"]);
  assert.equal((await f.answer("logs-7d", "dismiss")).statusCode, 404);
  await f.consents.ask(SESSION, { id: "access-14d", question: QUESTION, reference: "PR-3" });
  f.signIn(null);
  for (const how of ["allow", "dismiss"]) {
    const nobody = await f.answer("access-14d", how);
    assert.deepEqual([nobody.statusCode, nobody.json().code], [401, "vibe64_auth_required"], how);
    // The service refuses too, whatever its route checked first.
    await assert.rejects(f.consents[how](SESSION, { consentId: "access-14d", actor: null }),
      { status: 401, code: "vibe64_problem_report_person_required" }, how);
  }
  assert.equal((await f.cards()).length, 1);
  assert.equal(f.host.answers.length, 1);
});

test("a host's refusal of Allow reaches the person in its words, and the card stays to answer again", async (t) => {
  const refuse = new AppError(403, "Only the workspace's owner can let Vibe64 read this project.", { code: "host_owner_only" });
  const f = await fixture(t, { host: consentHost({ refuse }) });
  await f.consents.ask(SESSION, { id: "access-14d", question: QUESTION, reference: "PR-1" });
  const refused = await f.answer("access-14d", "allow");
  assert.deepEqual([refused.statusCode, refused.json()], [403, { code: "host_owner_only", error: "Only the workspace's owner can let Vibe64 read this project." }]);
  assert.equal(f.host.answers.length, 1);
  assert.equal((await f.cards()).length, 1);
  assert.equal((await f.answer("access-14d", "dismiss")).statusCode, 200);
});

test("only a host that takes answers asks; a question within its bounds; the same question once; the newest kept", async (t) => {
  const silent = consentHost();
  delete silent.answerConsent;
  const f = await fixture(t, { host: silent });
  assert.equal(await f.consents.ask(SESSION, { id: "access-14d", question: QUESTION, reference: "PR-1" }), null);
  assert.deepEqual(await f.cards(), []);

  const g = await fixture(t);
  for (const consent of [
    { id: "", question: QUESTION },
    { id: "x".repeat(PROBLEM_CONSENT_LIMITS.idCharacters + 1), question: QUESTION },
    { id: "access", question: "   " },
    { id: "access", question: "x".repeat(PROBLEM_CONSENT_LIMITS.questionCharacters + 1) },
    { id: "line\nbreak", question: QUESTION }
  ]) {
    assert.equal(await g.consents.ask(SESSION, { ...consent, reference: "PR-1" }), null, JSON.stringify(consent).slice(0, 80));
  }
  assert.deepEqual(await g.cards(), [], "a question the card cannot show is never asked");

  // A link that is not an absolute https address is not kept.
  const unlinked = await g.consents.ask(SESSION, { id: "access", question: "Let us in?", reference: "PR-1", link: "javascript:alert(1)" });
  assert.equal(unlinked.link, "");
  g.advance(1000);
  await g.consents.ask(SESSION, { id: "access", question: QUESTION, reference: "PR-2" });
  assert.deepEqual((await g.cards()).map(({ id, question, reference }) => [id, question, reference]), [["access", QUESTION, "PR-2"]]);
  for (let index = 0; index < PROBLEM_CONSENT_LIMITS.consents + 2; index += 1) {
    g.advance(1000);
    await g.consents.ask(SESSION, { id: `q-${index}`, question: `Question ${index}?`, reference: `PR-${index}` });
  }
  const cards = await g.cards();
  assert.equal(cards.length, PROBLEM_CONSENT_LIMITS.consents);
  assert.equal(cards[0].id, "q-2", "the oldest go first");
  assert.equal(cards.at(-1).id, `q-${PROBLEM_CONSENT_LIMITS.consents + 1}`);
  assert.deepEqual(readProblemConsents("{not json"), []);
  assert.deepEqual(readProblemConsents(JSON.stringify({ schema: "vibe64.problem-consents.v0", consents: cards })), []);
});

test("two Allows of one card at once tell the host once; the second finds it answered", async (t) => {
  const f = await fixture(t);
  await f.consents.ask(SESSION, { id: "access-14d", question: QUESTION, reference: "PR-1" });
  const results = await Promise.allSettled([1, 2].map(() => f.consents.allow(SESSION, { consentId: "access-14d", actor: ADA })));
  // Either call may take the lock first: one is allowed, the other finds the card answered.
  assert.deepEqual(results.map(({ status, value, reason }) => status === "fulfilled" ? [status, value.message] : [status, reason.status, reason.code])
    .sort(([a], [b]) => a.localeCompare(b)),
  [["fulfilled", ALLOWED], ["rejected", 404, "vibe64_problem_consent_missing"]]);
  assert.equal(f.host.answers.length, 1, "the host is told once");
  assert.deepEqual(await f.cards(), []);
});

test("a question asked while another is put away keeps both changes", async (t) => {
  const f = await fixture(t);
  await f.consents.ask(SESSION, { id: "logs-7d", question: "Read this project's logs for 7 days?", reference: "PR-2" });
  f.advance(1000);
  await Promise.all([
    f.consents.ask(SESSION, { id: "access-14d", question: QUESTION, reference: "PR-1" }),
    f.consents.dismiss(SESSION, { consentId: "logs-7d", actor: ADA })
  ]);
  assert.deepEqual((await f.cards()).map(({ id }) => id), ["access-14d"]);
});

test("a card left from a host that takes no answers now is refused with a reason, and stays to put away", async (t) => {
  const f = await fixture(t);
  await f.consents.ask(SESSION, { id: "access-14d", question: QUESTION, reference: "PR-1" });
  delete f.host.answerConsent;
  const refused = await f.answer("access-14d", "allow");
  assert.deepEqual([refused.statusCode, refused.json().code], [409, "vibe64_problem_consent_unanswerable"], refused.body);
  assert.equal((await f.cards()).length, 1);
  assert.equal((await f.answer("access-14d", "dismiss")).statusCode, 200);
  assert.deepEqual(await f.cards(), []);
});

test("a session the project lacks is refused before the host is told", async (t) => {
  const f = await fixture(t);
  await f.consents.ask(SESSION, { id: "access-14d", question: QUESTION, reference: "PR-1" });
  for (const how of ["allow", "dismiss"]) {
    await assert.rejects(f.consents[how]("2026-12-02_10-00-00", { consentId: "access-14d", actor: ADA }),
      { code: "vibe64_session_not_found" }, how);
  }
  assert.equal(f.host.answers.length, 0);
  assert.equal((await f.cards()).length, 1);
});

test("a person without the project can neither allow nor put away its session's card", async (t) => {
  const f = await fixture(t);
  await f.consents.ask(SESSION, { id: "access-14d", question: QUESTION, reference: "PR-1" });
  f.signIn(OUTSIDER);
  const answers = [];
  for (const how of ["allow", "dismiss"]) answers.push(await f.answer("access-14d", how));
  assert.deepEqual(answers.map((reply) => [reply.statusCode, reply.json().code]),
    [[403, "vibe64_project_forbidden"], [403, "vibe64_project_forbidden"]]);
  assert.equal(f.host.answers.length, 0, "the host is not told");
  assert.equal((await f.cards()).length, 1, "the card stays");
});
