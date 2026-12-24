import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createBrowserLoan } from "@local/vibe64-browser-loan/server/loan";
import { assertLenderPolicy, createLocalLenderPolicy } from "@local/vibe64-browser-loan/server/lender-policy";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { currentActorUser } from "@local/vibe64-execution/server";
import { Vibe64BrowserLoanFeature } from "../../packages/vibe64-browser-loan/src/server/Vibe64BrowserLoanFeature.js";
import { HOST_LOAN_MINUTES, ownerLenderPolicy } from "../fixtures/browserLenderPolicy.js";

const OWNER = Object.freeze({ username: "tony", role: "owner", displayName: "Tony" });
const MEMBER = Object.freeze({ username: "sam", role: "member", displayName: "Sam" });
const SESSION = "2026-12-03_10-41-53";
const SIGN_IN_URL = "https://vibe64.dev/account/open/acme";
const session = { projectSlug: "shop", sessionId: SESSION };
const CODE_BYTES = Buffer.alloc(32, 7);
const CODE = CODE_BYTES.toString("base64url");

// The person at this computer, from the local editor's own page.
const LOCAL_REQUEST = Object.freeze({
  ip: "127.0.0.1",
  headers: { host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" }
});
const REMOTE_REQUEST = Object.freeze({
  ip: "203.0.113.9",
  headers: { host: "editor.example", origin: "https://editor.example" }
});
const local = Object.freeze({ requestMeta: { request: LOCAL_REQUEST } });

function harness({ signedAgoMs = 60_000, lenderPolicy } = {}) {
  const clock = { now: Date.parse("2026-12-03T12:00:00Z") };
  const timers = [];
  const published = [];
  const browserLoan = createBrowserLoan({
    // The owner-only host's rule (tests/fixtures/browserLenderPolicy.js), unless a test gives another.
    lenderPolicy: lenderPolicy || ownerLenderPolicy({
      signInUrl: SIGN_IN_URL,
      signedInAt: async () => new Date(clock.now - signedAgoMs).toISOString(),
      now: () => clock.now
    }),
    now: () => clock.now,
    randomBytes: () => CODE_BYTES,
    publish: (change) => published.push(change),
    setTimer: (callback, ms) => {
      const timer = { callback, ms, cleared: false, unref() {} };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      if (timer) timer.cleared = true;
    }
  });
  return { browserLoan, clock, timers, published };
}

test("the owner lends for 15, 30 or 60 minutes, once, and gets the pairing code that once", async () => {
  for (const minutes of HOST_LOAN_MINUTES) {
    const { browserLoan, timers, published } = harness();
    const answer = await browserLoan.lend({ ...session, minutes, vibe64User: OWNER });
    assert.equal(answer.pairingCode, CODE);
    assert.equal(answer.loan.endsAt, new Date(Date.parse("2026-12-03T12:00:00Z") + minutes * 60_000).toISOString());
    assert.equal(answer.loan.lentByName, "Tony");
    assert.equal(JSON.stringify(answer.loan).includes(browserLoan.current().pairingCodeHash), false);
    assert.equal(timers[0].ms, minutes * 60_000);
    assert.deepEqual(published, [session]);
  }
  const { browserLoan } = harness();
  await assert.rejects(browserLoan.lend({ ...session, minutes: 20, vibe64User: OWNER }), { status: 400, code: "vibe64_browser_minutes_invalid" });
  await assert.rejects(browserLoan.lend({ ...session, sessionId: "../x", minutes: 15, vibe64User: OWNER }), { status: 400 });
  await browserLoan.lend({ ...session, minutes: 15, vibe64User: OWNER });
  await assert.rejects(browserLoan.lend({ ...session, minutes: 15, vibe64User: OWNER }), { status: 409, code: "vibe64_browser_already_lent" });
  await assert.rejects(browserLoan.lend({ projectSlug: "shop", sessionId: "other", minutes: 15, vibe64User: OWNER }),
    { status: 409, code: "vibe64_browser_lent_elsewhere" });
});

test("members, Colleague and a stale sign-in cannot lend; members cannot stop", async () => {
  const { browserLoan, published } = harness();
  await assert.rejects(browserLoan.lend({ ...session, minutes: 15, vibe64User: MEMBER }), { status: 403, code: "vibe64_owner_required" });
  await assert.rejects(browserLoan.lend({ ...session, minutes: 15, vibe64User: OWNER }, { colleague: true }), { status: 403 });
  await assert.rejects(browserLoan.lend({ ...session, minutes: 15, vibe64User: OWNER }, { channel: "automation" }), { status: 403 });
  const stale = harness({ signedAgoMs: 6 * 60_000 }).browserLoan;
  await assert.rejects(stale.lend({ ...session, minutes: 15, vibe64User: OWNER }),
    (error) => error.status === 403 && error.code === "vibe64_browser_confirmation_required" && error.details.signInUrl === SIGN_IN_URL);
  assert.equal(browserLoan.current(), null);
  assert.deepEqual(published, []);
  await browserLoan.lend({ ...session, minutes: 15, vibe64User: OWNER });
  await assert.rejects(browserLoan.stop({ ...session, vibe64User: MEMBER }), { status: 403 });
  await assert.rejects(browserLoan.stop({ ...session, vibe64User: OWNER }, { colleague: true }), { status: 403 });
  assert.ok(browserLoan.current());
});

test("the banner shows who lent it and until when, never the code; the owner sees where it is", async () => {
  const { browserLoan } = harness();
  await browserLoan.lend({ ...session, minutes: 30, vibe64User: OWNER });
  const seen = await browserLoan.status({ ...session, vibe64User: MEMBER });
  assert.deepEqual(seen,
    { active: true, lentByName: "Tony", endsAt: "2026-12-03T12:30:00.000Z", connected: false, lastCommand: null, canLend: false });
  const hash = browserLoan.current().pairingCodeHash;
  for (const view of [seen, await browserLoan.status({ ...session, vibe64User: OWNER })]) {
    const text = JSON.stringify(view);
    assert.equal(text.includes(CODE) || text.includes(hash) || text.includes("pairingCode"), false);
  }
  assert.equal((await browserLoan.status({ projectSlug: "shop", sessionId: "other", vibe64User: MEMBER })).active, false);
  assert.equal((await browserLoan.status({ projectSlug: "shop", sessionId: "other", vibe64User: MEMBER })).elsewhere, undefined);
  const owners = await browserLoan.status({ projectSlug: "shop", sessionId: "other", vibe64User: OWNER });
  assert.equal(owners.active, false);
  assert.deepEqual(owners.elsewhere, { ...session, endsAt: "2026-12-03T12:30:00.000Z" });
});

test("a loan ends at its time and at the owner's Stop, telling the relay and the banner", async () => {
  const { browserLoan, clock, timers, published } = harness();
  const ended = [];
  const unsubscribe = browserLoan.onEnd((loan, end) => ended.push([loan.sessionId, end.reason]));
  await browserLoan.lend({ ...session, minutes: 15, vibe64User: OWNER });
  clock.now += 15 * 60_000;
  timers[0].callback();
  assert.equal((await browserLoan.status({ ...session, vibe64User: MEMBER })).active, false);
  assert.equal((await browserLoan.status({ ...session, vibe64User: OWNER })).lastEnd.reason, "expired");
  assert.deepEqual(ended, [[SESSION, "expired"]]);
  assert.equal(published.length, 2);
  await assert.rejects(browserLoan.stop({ ...session, vibe64User: OWNER }), { status: 404, code: "vibe64_browser_not_lent" });
  await browserLoan.lend({ ...session, minutes: 15, vibe64User: OWNER });
  assert.equal((await browserLoan.stop({ ...session, vibe64User: OWNER })).lastEnd.reason, "stopped");
  assert.equal(timers[1].cleared, true);
  assert.equal(browserLoan.current(), null);
  unsubscribe();
  assert.deepEqual(ended, [[SESSION, "expired"], [SESSION, "stopped"]]);
});

test("the pairing code pairs once, a wrong one never, and commands publish at most once a second", async () => {
  const { browserLoan, clock, published } = harness();
  await browserLoan.lend({ ...session, minutes: 15, vibe64User: OWNER });
  assert.equal(browserLoan.pair("wrong"), null);
  assert.equal(browserLoan.pair(""), null);
  const lent = published.length;
  assert.equal(browserLoan.pair(CODE)?.sessionId, SESSION);
  assert.ok(browserLoan.current().pairedAt);
  assert.equal(browserLoan.pair(CODE), null);
  browserLoan.connectionChanged(true);
  // Pairing and connecting tell the banner once.
  assert.equal(published.length, lent + 1);
  assert.equal((await browserLoan.status({ ...session, vibe64User: MEMBER })).connected, true);
  const before = published.length;
  browserLoan.recordCommand({ op: "click", method: "Input.dispatchMouseEvent" });
  browserLoan.recordCommand({ op: "type", method: "Input.insertText" });
  assert.equal(published.length, before + 1);
  clock.now += 1000;
  browserLoan.recordCommand({ op: "read", method: "DOM.getDocument" });
  assert.equal(published.length, before + 2);
  assert.equal((await browserLoan.status({ ...session, vibe64User: MEMBER })).lastCommand.op, "read");
  // Past its time, a code pairs with nothing.
  const late = harness();
  await late.browserLoan.lend({ ...session, minutes: 15, vibe64User: OWNER });
  late.clock.now += 15 * 60_000;
  assert.equal(late.browserLoan.pair(CODE), null);
});

test("the last command of a burst reaches the banner after the throttle", async () => {
  const { browserLoan, clock, timers, published } = harness();
  await browserLoan.lend({ ...session, minutes: 15, vibe64User: OWNER });
  browserLoan.pair(CODE);
  browserLoan.connectionChanged(true);
  const before = published.length;
  browserLoan.recordCommand({ op: "eval" });
  clock.now += 200;
  browserLoan.recordCommand({ op: "screenshot" });
  assert.equal(published.length, before + 1);
  const trailing = timers.filter((timer) => !timer.cleared && timer.ms === 800);
  assert.equal(trailing.length, 1, "one trailing publish waits out the second");
  clock.now += 800;
  trailing[0].callback();
  assert.equal(published.length, before + 2);
  assert.equal((await browserLoan.status({ ...session, vibe64User: MEMBER })).lastCommand.op, "screenshot");
  // A burst that ends with the loan publishes nothing after it.
  clock.now += 1000;
  browserLoan.recordCommand({ op: "tabs" });
  assert.equal(published.length, before + 3);
  clock.now += 100;
  browserLoan.recordCommand({ op: "close" });
  const pending = timers.filter((timer) => !timer.cleared && timer.ms === 900);
  assert.equal(pending.length, 1);
  await browserLoan.stop({ ...session, vibe64User: OWNER });
  assert.equal(pending[0].cleared, true);
});

test("archiving the session the browser is lent to ends the loan; another session's archive does not", async () => {
  const { browserLoan } = harness();
  await browserLoan.lend({ ...session, minutes: 30, vibe64User: OWNER });
  assert.equal(browserLoan.sessionArchived({ projectSlug: session.projectSlug, sessionId: "2026-12-01_09-00-00" }), null);
  assert.equal(browserLoan.sessionArchived({ projectSlug: "other-project", sessionId: SESSION }), null);
  // An archive that does not say its project never guesses.
  assert.equal(browserLoan.sessionArchived({ projectSlug: "", sessionId: SESSION }), null);
  assert.equal(browserLoan.sessionArchived({ sessionId: SESSION }), null);
  assert.notEqual(browserLoan.current(), null);
  assert.equal(browserLoan.sessionArchived({ projectSlug: session.projectSlug, sessionId: SESSION }).reason, "session-archived");
  assert.equal(browserLoan.current(), null);
});

// Public's archive publishes its session change as sessionRealtimeEvents.js's createSessionChangedPublisher does: an
// entity.changed of the session, its realtime payload carrying the session id, its project and the reason (and an
// entity.summary of the same change for the project's list).
function archivedChange(projectSlug, sessionId, { type = "entity.changed", reason = "session-archived" } = {}) {
  return {
    source: "vibe64",
    entity: "session",
    operation: "updated",
    entityId: sessionId,
    scope: { kind: "global", id: null },
    type,
    realtime: {
      event: type === "entity.changed" ? "vibe64.session.changed" : "vibe64.session.summary.changed",
      payload: { sessionId, projectSlug, clientRefresh: { includeList: true }, reason }
    }
  };
}

/**
 * The feature's outputs as the server starts it, with the host's lender policy (null for none), and the event
 * listeners it registered and the events it published.
 */
async function startFeature(t, { lenderPolicy = null } = {}) {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-browser-loan-feature-"));
  t.after(() => rm(systemRoot, { recursive: true, force: true }));
  // The server configures the Studio project context, whose state root the site lists are kept in, before any feature.
  configureStudioProjectContext({ env: {}, home: systemRoot, explicitSystemRoot: path.join(systemRoot, "state"),
    explicitProjectsRoot: path.join(systemRoot, "projects"), explicitManagedSourceRoot: path.join(systemRoot, "sources") });
  const listeners = [];
  const published = [];
  const helperGroups = [];
  const routes = [];
  const actionIds = [];
  const outputs = await Vibe64BrowserLoanFeature.setup({
    actionCatalogue: { register: ({ actions }) => actionIds.push(...actions.map(({ id }) => id)) },
    env: {},
    events: { publish: async (event) => published.push(event), register: (listener) => listeners.push(listener) },
    fastify: { get: (routePath, options) => routes.push(`${options.websocket ? "WS" : "GET"} ${routePath}`) },
    http: { router: { register: (method, routePath) => routes.push(`${method} ${routePath}`) } },
    lenderPolicy,
    logger: silentLogger,
    terminals: { registerBuiltInHelperCommandGroup: (group) => helperGroups.push(group) }
  }, {});
  t.after(() => Vibe64BrowserLoanFeature.shutdown({}, { outputs }));
  return { actionIds, helperGroups, listeners, outputs, published, routes, systemRoot };
}

test("the editor ends the loan when public's archive of its session is published, and only then", async (t) => {
  const { actionIds, helperGroups, listeners, outputs, published, routes } = await startFeature(t, {
    lenderPolicy: ownerLenderPolicy({ signedInAt: async () => new Date(Date.now() - 60_000).toISOString() })
  });
  // The feature gives vibe64-helper its browser group, and the editor its loan's actions, routes and socket.
  assert.deepEqual(helperGroups.map(({ name }) => name), ["browser"]);
  assert.ok(actionIds.includes("vibe64.browser-loan.lend") && actionIds.includes("vibe64.browser-loan.extension-download"));
  assert.ok(routes.includes("WS /api/vibe64/browser-loan/socket"), routes.join("\n"));
  assert.ok(routes.includes("POST /api/vibe64/projects/:slug/browser-loan"), routes.join("\n"));
  const archived = listeners.find((listener) => listener.id === "vibe64.browser-loan.archived-session");
  assert.ok(archived, "the editor listens for archived sessions");
  const deliver = async (event) => {
    if (archived.matches(event)) await archived.handle(event);
  };

  await outputs.browserLoan.lend({ ...session, minutes: 30, vibe64User: OWNER });
  await deliver(archivedChange(session.projectSlug, "2026-12-01_09-00-00"));
  await deliver(archivedChange("other-project", SESSION));
  await deliver(archivedChange(session.projectSlug, SESSION, { reason: "session-created" }));
  await deliver(archivedChange("", SESSION));
  assert.notEqual(outputs.browserLoan.current(), null, "another session's change, or one without its project, leaves it");
  await deliver(archivedChange(session.projectSlug, SESSION));
  assert.equal(outputs.browserLoan.current(), null);
  assert.equal((await outputs.browserLoan.status({ ...session, vibe64User: OWNER })).lastEnd.reason, "session-archived");
  // Each change reaches only the session's viewers, whose banner reads the loan again.
  assert.equal(published.length, 2);
  for (const event of published) {
    assert.deepEqual(event.realtime, {
      audience: { room: `vibe64:project:shop:session:${SESSION}` },
      event: "vibe64.session.browser-loan",
      payload: session
    });
  }
});

test("without a host's policy, the person at this computer lends from their own editor's page", async (t) => {
  const { outputs } = await startFeature(t);
  const person = currentActorUser();
  const { loan } = await outputs.browserLoan.lend({ ...session, minutes: 15 }, local);
  assert.equal(loan.lentByName, person.displayName || person.username);
  assert.equal(outputs.browserLoan.current().lentBy, person.username);
  const view = await outputs.browserLoan.status(session, local);
  assert.equal(view.canLend, true);
  assert.deepEqual(view.durations, [15, 30, 60, "until-stopped"]);
  // A request from another computer, without a person its host signed in, sees only the banner's facts.
  const remote = await outputs.browserLoan.status(session, { requestMeta: { request: REMOTE_REQUEST } });
  assert.equal(remote.canLend, false);
  assert.equal(remote.durations, undefined);
  assert.equal(remote.lentByName, loan.lentByName);
  assert.equal((await outputs.browserLoan.stop(session, local)).lastEnd.reason, "stopped");
});

test("the local editor's policy refuses another computer, a request without one, Colleague and an automation", async () => {
  const policy = createLocalLenderPolicy({ localhostCheckBypassed: false });
  const { browserLoan, published } = harness({ lenderPolicy: policy });
  await assert.rejects(browserLoan.lend({ ...session, minutes: 15 }, { requestMeta: { request: REMOTE_REQUEST } }),
    { status: 403, code: "vibe64_browser_local_request_required" });
  await assert.rejects(browserLoan.lend({ ...session, minutes: 15 }), { status: 403, code: "vibe64_browser_local_request_required" });
  await assert.rejects(browserLoan.lend({ ...session, minutes: 15 }, { ...local, colleague: { thread: "t" } }),
    { status: 403, code: "vibe64_browser_owner_page_required" });
  await assert.rejects(browserLoan.lend({ ...session, minutes: 15 }, { ...local, channel: "automation" }),
    { status: 403, code: "vibe64_browser_owner_page_required" });
  assert.equal(browserLoan.current(), null);
  assert.deepEqual(published, []);
  // A person the host signed in lends as themselves, and only the workspace owner does.
  await assert.rejects(browserLoan.lend({ ...session, minutes: 15, vibe64User: MEMBER }, { requestMeta: { request: REMOTE_REQUEST } }),
    { status: 403, code: "vibe64_owner_required" });
  const { loan } = await browserLoan.lend({ ...session, minutes: 15, vibe64User: OWNER }, { requestMeta: { request: REMOTE_REQUEST } });
  assert.equal(loan.lentByName, "Tony");
  // The lender is the user the policy is given, never one it finds on the request: a request from another computer
  // carrying a signed-in member lends nothing as this computer's account.
  for (const operation of ["lend", "stop", "status", "site-lists"]) {
    await assert.rejects(policy.admit({ operation, request: { ...REMOTE_REQUEST, vibe64User: MEMBER }, vibe64User: null, context: {} }),
      { status: 403, code: "vibe64_browser_local_request_required" }, operation);
  }
});

test("the local editor offers until it is stopped as well as 15, 30 and 60 minutes; a host's policy must be whole", async (t) => {
  // Lending until stopped is browserLoanChoices.unit.test.js's.
  assert.deepEqual(createLocalLenderPolicy({ localhostCheckBypassed: false }).durations, [15, 30, 60, "until-stopped"]);
  assert.doesNotThrow(() => assertLenderPolicy(null));
  assert.doesNotThrow(() => assertLenderPolicy(ownerLenderPolicy()));
  for (const policy of [{ durations: [15] }, { admit: async () => ({}), durations: [] }, { admit: async () => ({}), durations: [0] },
    { admit: async () => ({}), durations: ["forever"] },
    // Longer than a timer can wait (2^31 - 1 ms, 35791 minutes and a bit): its loan would end at once.
    { admit: async () => ({}), durations: [15, 35_792] }]) {
    assert.throws(() => assertLenderPolicy(policy), TypeError, JSON.stringify(policy.durations));
  }
  assert.doesNotThrow(() => assertLenderPolicy({ admit: async () => ({}), durations: [35_791] }));
  await assert.rejects(startFeature(t, { lenderPolicy: { admit: async () => ({}) } }), TypeError);
});
