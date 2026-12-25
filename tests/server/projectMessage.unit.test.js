import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { sessionClosingMetadata } from "@local/vibe64-runtime/server/sessionLifecycle";
import { listProjectSessions, readProjectPreview, sendProjectMessage } from "../../packages/vibe64-terminals/src/server/projectMessage.js";
import { createAgentSessionCommandService, prepareAgentSessionCommand } from "../../packages/vibe64-terminals/src/server/agentSessionCommand.js";
import { prepareAgentHelperCommand } from "../../packages/vibe64-terminals/src/server/agentHelperCommand.js";
import { createProjectServices } from "../../packages/vibe64-terminals/src/server/projectServices.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

/** A signal tests wake on each publication: `wake()` resolves every `next()` asked before it; `next()` fails after `ms` naming what it waited for. */
function publicationSignal() {
  const waiting = new Set();
  return {
    wake() {
      for (const wake of [...waiting]) wake();
    },
    next(label, ms = 8_000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waiting.delete(wake); reject(new Error(`Timed out waiting for ${label}`)); }, ms);
        const wake = () => { clearTimeout(timer); waiting.delete(wake); resolve(); };
        waiting.add(wake);
      });
    }
  };
}

test("project messages use only the current selected Main session with fresh access and fire-and-forget delivery", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-message-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime") });
  await store.createSession({ runtimeKind: "genesis", sessionId: "source" });
  const published = [];
  const actor = { username: "owner" };
  const input = { sourceProject: "online", sourceSession: "source", projectSlug: "jskit-ai", message: "Review and ping me.", messageId: "receipt", actor };
  let open = true, selection = "selected-1", closing = false, denied = false;
  const sent = [];
  const delivery = Promise.withResolvers();
  const failures = [];
  const publications = publicationSignal();
  let publishCount = 0;
  const dependencies = {
    authorize: async (identity, slug) => {
      assert.equal(identity, actor); assert.equal(slug, "jskit-ai");
      if (denied) throw new Error("Access revoked");
      return actor;
    },
    project: {
      runInProjectContext: async (slug, operation, options) => {
        assert.ok(["jskit-ai", "online"].includes(slug)); assert.equal(options.vibe64User, actor); return operation();
      },
      readCurrentProject: async () => ({ runtime: { open } }),
      createRuntime: async () => ({ store: { readCurrentSession: async () => selection ? { sessionId: selection } : null } }),
      createRuntimeWithoutSource(options) { return this.createRuntime(options); },
      createSessionStore: async () => store
    },
    assertOpen: () => { if (closing) throw new Error("Project is closing"); },
    prepare: async () => {},
    send: async (...args) => { sent.push(args); return delivery.promise; },
    publish: async (sessionId, patch) => { assert.equal(sessionId, "source"); published.push(patch); publishCount += 1; publications.wake(); },
    reportFailure: (error, receipt) => failures.push({ error, receipt })
  };
  // Native delivery stays pending until this test resolves it below, so the send resolving at all
  // proves the sender does not wait for it; a sender that waited would hang until the test's timeout.
  let deliverySettled = false;
  delivery.promise.then(() => { deliverySettled = true; });
  const result = await sendProjectMessage(input, dependencies);
  assert.equal(sent.length, 1);
  assert.equal(deliverySettled, false, "The send resolved while native delivery was still pending");
  assert.equal(result.accepted, true);
  assert.equal(result.delivered, undefined);
  assert.equal(result.sessionId, "selected-1");
  assert.equal(result.messageId, "receipt");
  assert.match(sent[0][1].message, /^From project online \(session source\)/);
  assert.match(sent[0][1].message, /not new human authorization/);
  assert.match(sent[0][1].message, /message-project online --session source;/);
  assert.equal(sent[0][1].submissionKind, undefined); // Existing owner chooses send or steering.
  assert.equal(sent[0][1].displayMessage, input.message);
  assert.equal(sent[0][1].turnMetadata.projectMessage.direction, "received");
  assert.match(sent[0][1].message, /ask the person once/);
  assert.match(sent[0][1].message, /ordinary chat answer reaches only the person, not the sender/);
  assert.match(sent[0][1].message, /Write naturally in Markdown/);
  assert.match(sent[0][1].message, /not as visible prefixes/);
  assert.equal((await store.readConversationLog("source"))[0].metadata.projectMessage.status, "accepted");
  assert.equal(published[0].payload.conversationLogPatch.type, "upsert-turn");
  selection = "selected-2";
  await sendProjectMessage({ ...input, messageId: "new-receipt" }, dependencies);
  assert.equal(sent[1][0], "selected-2");
  open = false;
  await assert.rejects(sendProjectMessage(input, dependencies), /project is closed/);
  open = true; selection = null;
  await assert.rejects(sendProjectMessage(input, dependencies), /no selected session/);
  selection = "selected-3"; closing = true;
  await assert.rejects(sendProjectMessage(input, dependencies), /closing/);
  closing = false; denied = true;
  await assert.rejects(sendProjectMessage(input, dependencies), /Access revoked/);
  assert.equal(sent.length, 2);
  denied = false;
  dependencies.prepare = async () => { throw new Error("Assistant unavailable"); };
  await assert.rejects(sendProjectMessage(input, dependencies), /Assistant unavailable/);
  assert.equal(sent.length, 2);
  delivery.resolve({ ok: true, delivered: true });
  // The log is written before each publication, so a read after one sees what it announced.
  async function waitForStatus(status, count) {
    for (;;) {
      const seen = publishCount;
      const turns = await store.readConversationLog("source");
      if (turns.filter(turn => turn.metadata?.projectMessage?.status === status).length === count) return turns;
      if (publishCount === seen) await publications.next(`${count} sender turn(s) with status ${status}`);
    }
  }
  await waitForStatus("delivered", 2);
  assert.equal(failures.length, 0);
  dependencies.prepare = async () => {};
  const failed = Promise.withResolvers();
  dependencies.reportFailure = (error, receipt) => failed.resolve({ error, receipt });
  dependencies.send = async () => { throw new Error("Native start failed later"); };
  const accepted = await sendProjectMessage(input, dependencies);
  assert.equal(accepted.accepted, true);
  const reported = await failed.promise;
  assert.equal(reported.error.message, "Native start failed later");
  assert.equal(reported.receipt.sessionId, "selected-3");
  assert.equal(reported.receipt.messageId, input.messageId);
  await waitForStatus("failed", 1);
  dependencies.send = async () => ({ ok: true });
  await sendProjectMessage({ ...input, messageId: "queued" }, dependencies);
  const turns = await waitForStatus("accepted", 1);
  assert.equal(turns.length, 4, "Receipt updates reuse their original turn");
  selection = "selected-1";
  dependencies.send = async () => ({ ok: true, delivered: true, duplicate: true });
  await sendProjectMessage(input, dependencies);
  assert.equal((await store.readConversationLog("source")).length, 4, "Retries do not duplicate sender history");
  await assert.rejects(sendProjectMessage({ ...input, message: "Changed text" }, dependencies), /different text/);
});

test("the installed helper sends through its bound socket and supplies server-owned origin", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-message-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const service = createAgentSessionCommandService({ waitForWorkspaceSetup: () => null, logger: silentLogger,
    project: {
      readCurrentProject: async () => ({ slug: "online", projectRoot: root }),
      runInProjectContext: async (slug, operation) => { assert.equal(slug, "online"); return operation(); },
      createSessionStore: async () => ({
        readSessionSourceDescriptor: async () => ({ metadata: { source_path: path.join(root, "sessions/active/source/source"), source_kind: "session_clone", source_path_authority: "managed_session_source" } }),
        readMetadataValue: async () => JSON.stringify({ status: "working", submittedBy: { username: "owner" } })
      })
    },
    sendProjectMessage: async input => { calls.push(input); return { ok: true, sessionId: "selected", messageId: input.messageId }; },
    stopOwnedExecutions: async () => ({ supported: true, ok: true })
  });
  // The session's command service closes in the finally, before the after hooks remove the test's folder
  // (node:test runs after hooks in the order they were added).
  try {
    const prepared = await prepareAgentSessionCommand({ commandService: service, sessionId: "source", wrapperHostDir: root });
    await prepareAgentHelperCommand({ env: process.env, wrapperHostDir: root });
    const result = await promisify(execFile)(path.join(root, "vibe64-helper"),
      ["session", "message-project", "jskit-ai", "Publish then ping online with the version.", "stable-id"],
      { env: { PATH: process.env.PATH, VIBE64_SESSION_RENAME_CONTROL: prepared.env.VIBE64_SESSION_RENAME_CONTROL } });
    assert.equal(JSON.parse(result.stdout).sessionId, "selected");
    assert.deepEqual(calls, [{ projectSlug: "jskit-ai", message: "Publish then ping online with the version.",
      messageId: "stable-id", sourceProject: "online", sourceSession: "source", actor: { username: "owner" } }]);
    await promisify(execFile)(path.join(root, "vibe64-helper"),
      ["session", "message-project", "online", "--session", "other-session", "Please check this.", "exact-id"],
      { env: { PATH: process.env.PATH, VIBE64_SESSION_RENAME_CONTROL: prepared.env.VIBE64_SESSION_RENAME_CONTROL } });
    assert.deepEqual(calls[1], { projectSlug: "online", destinationSessionId: "other-session", message: "Please check this.",
      messageId: "exact-id", sourceProject: "online", sourceSession: "source", actor: { username: "owner" } });
    await assert.rejects(promisify(execFile)(path.join(root, "vibe64-helper"),
      ["session", "message-project", "online", "--session", "other-session"],
      { env: { PATH: process.env.PATH, VIBE64_SESSION_RENAME_CONTROL: prepared.env.VIBE64_SESSION_RENAME_CONTROL } }), /Usage:/);
    assert.equal(calls.length, 2, "Malformed addressing never reaches the command service");
  } finally {
    await service.closeAllForSession("source");
  }
});

test("exact same-project messages and replies retain their recipients and reject self-delivery without side effects", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-message-siblings-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime") });
  for (const sessionId of ["a", "b", "other"]) await store.createSession({ runtimeKind: "genesis", sessionId });
  let selected = "other";
  let delivered;
  const sent = [], prepared = [], failures = [];
  const dependencies = {
    authorize: async (actor, project) => { assert.equal(project, "books"); return actor; },
    project: {
      runInProjectContext: async (project, operation) => { assert.equal(project, "books"); return operation(); },
      readCurrentProject: async () => ({ runtime: { open: true } }),
      createRuntime: async () => ({
        listSessionSummaries: options => store.listSessionSummaries(options),
        store: { readSession: store.readSession, readCurrentSession: () => store.readSession(selected) }
      }),
      createRuntimeWithoutSource(options) { return this.createRuntime(options); },
      createSessionStore: async () => store
    },
    assertOpen: () => {},
    prepare: async (sessionId, options) => { prepared.push(sessionId); assert.equal(options.requireSelectedSession, false); },
    send: async (sessionId, message) => {
      sent.push({ sessionId, message });
      await store.conversationStorage.write(sessionId, async transaction => {
        await transaction.appendMessage(await transaction.nextTurnId(), {
          role: "user", messageId: message.messageId, text: message.displayMessage, at: new Date().toISOString(),
          turnMetadata: message.turnMetadata
        });
      });
      return { ok: true, delivered: true };
    },
    publish: async (_sessionId, patch) => {
      if (patch.payload.conversationLogPatch.turn.metadata.projectMessage.status === "delivered") delivered.resolve();
    },
    reportFailure: error => { failures.push(error); delivered.reject(error); }
  };
  for (const [sourceSession, destinationSessionId] of [["a", "b"], ["b", "a"]]) {
    delivered = Promise.withResolvers();
    const receipt = await sendProjectMessage({ sourceProject: "books", projectSlug: "books",
      sourceSession, destinationSessionId, message: `From ${sourceSession}`, messageId: `from-${sourceSession}` }, dependencies);
    await delivered.promise;
    assert.equal(receipt.sessionId, destinationSessionId);
    assert.equal(sent.at(-1).sessionId, destinationSessionId);
    assert.ok(sent.at(-1).message.message.includes(`message-project books --session ${sourceSession};`));
    const outbound = (await store.readConversationLog(sourceSession)).find(turn => turn.metadata?.projectMessage?.direction === "sent");
    const inbound = (await store.readConversationLog(destinationSessionId)).find(turn => turn.metadata?.projectMessage?.direction === "received");
    assert.equal(outbound.metadata.projectMessage.status, "delivered");
    assert.equal(outbound.metadata.projectMessage.sessionId, destinationSessionId);
    assert.equal(inbound.metadata.projectMessage.sourceSession, sourceSession);
  }
  assert.equal((await store.readConversationLog("other")).length, 0, "The selected session never receives explicit messages");
  selected = "a";
  const input = { sourceProject: "books", projectSlug: "books", sourceSession: "a", message: "Do not send", messageId: "refused" };
  for (const target of [{}, { destinationSessionId: "a" }]) {
    await assert.rejects(sendProjectMessage({ ...input, ...target }, dependencies), { code: "vibe64_project_message_self_delivery" });
  }
  await assert.rejects(sendProjectMessage({ ...input, destinationSessionId: "" }, dependencies), /session ID or name is required/);
  await assert.rejects(sendProjectMessage({ ...input, destinationSessionId: "missing" }, dependencies), { code: "vibe64_project_session_not_found" });
  await store.writeStatus("b", "blocked");
  await assert.rejects(sendProjectMessage({ ...input, destinationSessionId: "b" }, dependencies), /not active/);
  // Production: "mb #87" was accepted, then failed inside the recipient's chat.
  for (const messageId of ["mb #87", "x".repeat(129)]) {
    await assert.rejects(sendProjectMessage({ ...input, sourceSession: "c", destinationSessionId: "b", messageId }, dependencies),
      { code: "vibe64_project_message_id_invalid" });
  }
  assert.deepEqual(prepared, ["b", "a"]);
  assert.equal(sent.length, 2);
  assert.equal((await store.readConversationLog("a")).length, 2, "Rejected messages leave no sender receipts");
  assert.deepEqual(failures, []);
});

test("project-preview returns the other project's current Preview URL through the bound helper", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-preview-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = [];
  const service = createAgentSessionCommandService({ waitForWorkspaceSetup: () => null, logger: silentLogger,
    project: {
      readCurrentProject: async () => ({ slug: "inspector", projectRoot: root }),
      runInProjectContext: async (slug, operation) => { assert.equal(slug, "inspector"); return operation(); },
      createSessionStore: async () => ({
        readSessionSourceDescriptor: async () => ({ metadata: { source_path: path.join(root, "sessions/active/source/source"), source_kind: "session_clone", source_path_authority: "managed_session_source" } }),
        readMetadataValue: async () => JSON.stringify({ status: "working", submittedBy: { username: "owner" } })
      })
    },
    readProjectPreview: async input => { calls.push(input); return { ok: true, url: "https://v64preview-abc.example.test/?vibe64_preview_token=t" }; },
    stopOwnedExecutions: async () => ({ supported: true, ok: true })
  });
  // The session's command service closes in the finally, before the after hooks remove the test's folder
  // (node:test runs after hooks in the order they were added).
  try {
    const prepared = await prepareAgentSessionCommand({ commandService: service, sessionId: "source", wrapperHostDir: root });
    await prepareAgentHelperCommand({ env: process.env, wrapperHostDir: root });
    const env = { PATH: process.env.PATH, VIBE64_SESSION_RENAME_CONTROL: prepared.env.VIBE64_SESSION_RENAME_CONTROL };
    const result = await promisify(execFile)(path.join(root, "vibe64-helper"), ["session", "project-preview", "shop"], { env });
    assert.equal(result.stdout, "https://v64preview-abc.example.test/?vibe64_preview_token=t\n");
    await promisify(execFile)(path.join(root, "vibe64-helper"), ["session", "project-preview", "shop", "--session", "s-2"], { env });
    assert.deepEqual(calls, [
      { projectSlug: "shop", sourceProject: "inspector", sourceSession: "source", actor: { username: "owner" } },
      { projectSlug: "shop", destinationSessionId: "s-2", sourceProject: "inspector", sourceSession: "source", actor: { username: "owner" } }
    ]);
    await assert.rejects(promisify(execFile)(path.join(root, "vibe64-helper"), ["session", "project-preview", "shop", "--session"], { env }), /Usage:/);
    assert.equal(calls.length, 2, "Malformed addressing never reaches the command service");
  } finally {
    await service.closeAllForSession("source");
  }
});

test("readProjectPreview re-reads the Preview, never waits past its bound and refuses closed or own sessions", async () => {
  const actor = { username: "owner" };
  let open = true, session = { sessionId: "mb-1", status: "active" }, statuses = [];
  const launched = [];
  const dependencies = {
    authorize: async (identity, slug) => { assert.equal(identity, actor); assert.equal(slug, "shop"); return actor; },
    assertOpen: () => {},
    project: {
      runInProjectContext: async (slug, operation, options) => { assert.equal(slug, "shop"); assert.equal(options.vibe64User, actor); return operation(); },
      readCurrentProject: async () => ({ runtime: { open } }),
      createRuntime: async () => ({
        listSessionSummaries: async () => session ? [{ sessionName: session.sessionId, metadata: {}, ...session }] : [],
        store: { readCurrentSession: async () => session }
      }),
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    launchTarget: { launchStatus: async id => { launched.push(id); return statuses.shift() || { previewTarget: {} }; } },
    waitMs: 60,
    pollMs: 5
  };
  const input = { projectSlug: "shop", sourceProject: "inspector", sourceSession: "source", actor };
  statuses = [{ previewTarget: {} }, { previewTarget: { href: "http://127.0.0.1:49200/?vibe64_preview_token=a" } }];
  assert.deepEqual(await readProjectPreview(input, dependencies),
    { ok: true, projectSlug: "shop", sessionId: "mb-1", url: "http://127.0.0.1:49200/?vibe64_preview_token=a" });
  statuses = [{ previewTarget: { href: "http://127.0.0.1:49201/?vibe64_preview_token=b" } }];
  assert.equal((await readProjectPreview(input, dependencies)).url, "http://127.0.0.1:49201/?vibe64_preview_token=b", "A restarted Preview is read fresh");
  statuses = [];
  const started = Date.now();
  await assert.rejects(readProjectPreview(input, dependencies), { code: "vibe64_project_preview_not_running" });
  assert.ok(Date.now() - started < 1000, "A stopped Preview fails within the bound");
  statuses = [{ preview: { stoppedIntent: true }, previewTarget: { href: "http://127.0.0.1:49202/" } }];
  await assert.rejects(readProjectPreview(input, dependencies), { code: "vibe64_project_preview_not_running" });
  statuses = [{ ok: false, error: "Session is closing.", code: "vibe64_session_closing" }];
  await assert.rejects(readProjectPreview(input, dependencies), { code: "vibe64_session_closing" });
  const before = launched.length;
  open = false;
  await assert.rejects(readProjectPreview(input, dependencies), { code: "vibe64_project_preview_project_closed" });
  open = true;
  session = { sessionId: "mb-1", status: "blocked" };
  await assert.rejects(readProjectPreview({ ...input, destinationSessionId: "mb-1" }, dependencies), { code: "vibe64_project_preview_session_unavailable" });
  session = null;
  await assert.rejects(readProjectPreview(input, dependencies), { code: "vibe64_project_preview_session_unavailable" });
  session = { sessionId: "source", status: "active" };
  await assert.rejects(readProjectPreview({ ...input, sourceProject: "shop" }, dependencies), { code: "vibe64_project_preview_self" });
  assert.equal(launched.length, before, "Closed, inactive and own sessions never read or start a Preview");
});

const GEOFF = "2026-10-13_23-38-44";
const JOBS = "2026-10-21_06-04-48";

/**
 * A project "books" whose selected session is Geoff, with one other active
 * session, "new owners jobs", and sessions no message may reach: a blocked
 * one, a closing one and a hidden renewal successor.
 */
async function booksProject(t, extraSessions = []) {
  const root = await mkdtemp(path.join(os.tmpdir(), "project-message-names-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime") });
  const sessions = [
    [GEOFF, "Geoff"],
    [JOBS, "new owners jobs"],
    ["2026-10-01_09-00-00", "New Owners Jobs", "blocked"],
    ["2026-10-02_09-00-00", "Closing", "closing"],
    ["2026-10-03_09-00-00", "Renewing", "renewal_pending"],
    ...extraSessions
  ];
  for (const [sessionId, name, state] of sessions) {
    await store.createSession({ runtimeKind: "genesis", sessionId });
    await store.writeSessionLabel(sessionId, name);
    if (state === "blocked") await store.writeStatus(sessionId, "blocked");
    if (state === "closing") {
      for (const [metadataName, value] of Object.entries(sessionClosingMetadata("closing"))) {
        await store.writeMetadataValue(sessionId, metadataName, value);
      }
    }
    if (state === "renewal_pending") await writeFile(store.paths(sessionId).statusPath, "renewal_pending\n");
  }
  const selection = { sessionId: GEOFF };
  const sent = [];
  const deliveredReceipts = [];
  const deliveries = publicationSignal();
  const project = {
    runInProjectContext: async (slug, operation) => { assert.equal(slug, "books"); return operation(); },
    readCurrentProject: async () => ({ runtime: { open: true } }),
    createRuntimeWithoutSource: async () => ({
      listSessionSummaries: options => store.listSessionSummaries(options),
      store: { readSession: store.readSession, readCurrentSession: () => store.readSession(selection.sessionId) }
    }),
    createSessionStore: async () => store
  };
  const access = { project, authorize: async actor => actor, assertOpen: () => {} };
  const messaging = {
    ...access,
    prepare: async () => {},
    send: async (sessionId, message) => { sent.push({ sessionId, message }); return { ok: true, delivered: true }; },
    publish: async (_sessionId, patch) => {
      if (patch.payload.conversationLogPatch.turn.metadata.projectMessage.status === "delivered") deliveredReceipts.push(patch);
      deliveries.wake();
    },
    reportFailure: error => assert.fail(error)
  };
  async function waitForDeliveries(count) {
    while (deliveredReceipts.length < count) await deliveries.next(`${count} delivered receipts (${deliveredReceipts.length} so far)`);
    assert.equal(deliveredReceipts.length, count);
  }
  return { root, store, selection, sent, access, messaging, waitForDeliveries };
}

test("an assistant finds the other session by listing, or by its name, without anyone giving an ID", async (t) => {
  const books = await booksProject(t);
  const service = createAgentSessionCommandService({ waitForWorkspaceSetup: () => null, logger: silentLogger,
    project: {
      readCurrentProject: async () => ({ slug: "books", projectRoot: books.root }),
      runInProjectContext: async (slug, operation) => { assert.equal(slug, "books"); return operation(); },
      createSessionStore: async () => ({
        readSessionSourceDescriptor: async () => ({ metadata: { source_path: path.join(books.root, `sessions/active/${GEOFF}/source`), source_kind: "session_clone", source_path_authority: "managed_session_source" } }),
        readMetadataValue: async () => JSON.stringify({ status: "working", submittedBy: { username: "owner" } })
      })
    },
    listProjectSessions: input => listProjectSessions(input, books.access),
    sendProjectMessage: input => sendProjectMessage(input, books.messaging),
    stopOwnedExecutions: async () => ({ supported: true, ok: true })
  });
  // The session's command service closes in the finally, before the after hooks remove the test's folder
  // (node:test runs after hooks in the order they were added).
  try {
    const prepared = await prepareAgentSessionCommand({ commandService: service, sessionId: GEOFF, wrapperHostDir: books.root });
    await prepareAgentHelperCommand({ env: process.env, wrapperHostDir: books.root });
    const helper = args => promisify(execFile)(path.join(books.root, "vibe64-helper"), ["session", ...args],
      { env: { PATH: process.env.PATH, VIBE64_SESSION_RENAME_CONTROL: prepared.env.VIBE64_SESSION_RENAME_CONTROL } });

    // "Send this to the other session": the selected session is the sender itself.
    const refused = await helper(["message-project", "books", "Please pick up the owners jobs."]).then(
      () => assert.fail("Self-delivery was accepted"), error => error);
    assert.match(refused.stderr, /selected session of books receives the message, and that is your own session/);
    assert.match(refused.stderr, /run `vibe64-helper session list-project books`/);
    assert.match(refused.stderr, /--session <id-or-name>/);
    assert.match(refused.stderr, /If exactly one other active session is listed, send to it/);
    assert.doesNotMatch(refused.stderr, /no other recipient exists/);
    assert.equal(books.sent.length, 0);

    const listed = await helper(["list-project", "books"]);
    assert.equal(listed.stdout, `${GEOFF}  Geoff  (your session, selected)\n${JOBS}  new owners jobs\n`);
    const { sessions } = JSON.parse((await helper(["list-project", "books", "--json"])).stdout);
    assert.deepEqual(sessions, [
      { sessionId: GEOFF, sessionName: "Geoff", own: true, selected: true },
      { sessionId: JOBS, sessionName: "new owners jobs", own: false, selected: false }
    ]);
    const others = sessions.filter(session => !session.own);
    assert.equal(others.length, 1, "Exactly one other active session, so the assistant uses it");
    const byId = JSON.parse((await helper(["message-project", "books", "--session", others[0].sessionId, "Please pick up the owners jobs.", "jobs-1"])).stdout);
    assert.equal(byId.sessionId, JOBS);

    // "Send this to new owners jobs": the name is enough.
    const byName = JSON.parse((await helper(["message-project", "books", "--session", "New Owners Jobs", "Here is the follow-up.", "jobs-2"])).stdout);
    assert.equal(byName.sessionId, JOBS);
    assert.deepEqual(books.sent.map(delivery => delivery.sessionId), [JOBS, JOBS]);
    await books.waitForDeliveries(2);

    for (const malformed of [["list-project"], ["list-project", "books", "--yaml"], ["list-project", "books", "--json", "extra"]]) {
      await assert.rejects(helper(malformed), /Usage:/);
    }
    const usage = (await helper(["--help"])).stdout;
    assert.match(usage, /list-project <project> \[--json\]/);
    assert.match(usage, /--session <session-id-or-name>/);
    assert.match(usage, /If exactly one other active session is listed, use it/);

    await books.store.writeStatus(JOBS, "blocked");
    assert.equal((await helper(["list-project", "books"])).stdout,
      `${GEOFF}  Geoff  (your session, selected)\nNo other active session of books can receive a message.\n`);
  } finally {
    await service.closeAllForSession(GEOFF);
  }
});

test("--session resolves an exact ID first, then one active session by name, and never falls back to the selection", async (t) => {
  const books = await booksProject(t, [
    ["2026-10-22_08-00-00", JOBS],
    ["2026-10-23_08-00-00", "Review"],
    ["2026-10-24_08-00-00", "REVIEW"]
  ]);
  books.selection.sessionId = JOBS;
  const input = { sourceProject: "books", projectSlug: "books", sourceSession: GEOFF, message: "Hello", actor: { username: "owner" } };
  const send = (destinationSessionId, messageId) => sendProjectMessage({ ...input, destinationSessionId, messageId }, books.messaging);

  assert.equal((await send("  new OWNERS jobs ", "name")).sessionId, JOBS, "Names ignore case and spaces; blocked namesakes do not count");
  assert.equal((await send(JOBS, "id")).sessionId, JOBS, "An exact ID wins over a session named like that ID");
  assert.equal((await send("2026-10-22_08-00-00", "other-id")).sessionId, "2026-10-22_08-00-00");

  const ambiguous = await send("review", "ambiguous").then(() => assert.fail("Ambiguous name was accepted"), error => error);
  assert.equal(ambiguous.code, "vibe64_project_session_ambiguous");
  assert.match(ambiguous.message, /2 active sessions of books are named "review": 2026-10-23_08-00-00 "Review"; 2026-10-24_08-00-00 "REVIEW"/);
  assert.deepEqual(ambiguous.details.candidates.map(candidate => candidate.sessionId), ["2026-10-23_08-00-00", "2026-10-24_08-00-00"]);

  const missing = await send("nobody", "missing").then(() => assert.fail("Unknown name was accepted"), error => error);
  assert.equal(missing.code, "vibe64_project_session_not_found");
  assert.match(missing.message, /books has no active session with the ID or name "nobody"/);
  assert.match(missing.message, new RegExp(`${GEOFF} "Geoff" \\(your session\\); ${JOBS} "new owners jobs"`));
  assert.equal(missing.details.candidates.length, 5);

  for (const inactiveName of ["Closing", "Renewing"]) {
    await assert.rejects(send(inactiveName, "inactive"), { code: "vibe64_project_session_not_found" });
  }
  await assert.rejects(send("2026-10-01_09-00-00", "blocked"), { code: "vibe64_project_message_session_unavailable" });
  const self = await send("geoff", "self").then(() => assert.fail("Self-delivery was accepted"), error => error);
  assert.equal(self.code, "vibe64_project_message_self_delivery");
  assert.match(self.message, /--session geoff names your own session/);
  assert.equal(books.sent.length, 3, "Refused addresses never reach the selected session");
  await books.waitForDeliveries(3);

  const launched = [];
  const preview = { ...books.access, launchTarget: { launchStatus: async id => { launched.push(id); return { previewTarget: { href: "http://127.0.0.1:49300/" } }; } } };
  const previewInput = { projectSlug: "books", sourceProject: "books", sourceSession: GEOFF, actor: input.actor };
  assert.equal((await readProjectPreview({ ...previewInput, destinationSessionId: "new owners jobs" }, preview)).sessionId, JOBS);
  await assert.rejects(readProjectPreview({ ...previewInput, destinationSessionId: "review" }, preview), { code: "vibe64_project_session_ambiguous" });
  await assert.rejects(readProjectPreview({ ...previewInput, destinationSessionId: "Geoff" }, preview), { code: "vibe64_project_preview_self" });
  assert.deepEqual(launched, [JOBS]);

  const listing = await listProjectSessions({ projectSlug: "books", sourceProject: "other", sourceSession: "x", actor: input.actor }, books.access);
  assert.deepEqual(listing.sessions.map(session => [session.sessionId, session.own, session.selected]), [
    [GEOFF, false, false], [JOBS, false, true], ["2026-10-22_08-00-00", false, false],
    ["2026-10-23_08-00-00", false, false], ["2026-10-24_08-00-00", false, false]
  ]);
});

test("list-project refuses a closed project and a malformed slug with their own codes", async (t) => {
  const books = await booksProject(t);
  const closed = { ...books.access, project: { ...books.access.project, readCurrentProject: async () => ({ runtime: { open: false } }) } };
  await assert.rejects(listProjectSessions({ projectSlug: "books", sourceProject: "books", sourceSession: GEOFF, actor: null }, closed),
    { code: "vibe64_project_sessions_project_closed" });
  await assert.rejects(listProjectSessions({ projectSlug: "Books!", sourceProject: "books", sourceSession: GEOFF, actor: null }, books.access),
    { code: "vibe64_project_sessions_input_required" });
});

test("list-project and project-preview refuse a closing project as their own, never as a message's", async (t) => {
  const books = await booksProject(t);
  // The host's project services with the project's Close begun, wired as serviceCommandServices.js wires them.
  const services = createProjectServices();
  const context = { projectContextRoot: books.root };
  services.beginClose(context);
  const closing = { ...books.access, assertOpen: (_projectRecord, refusal) => services.assertOpen(context, refusal) };
  const input = { projectSlug: "books", sourceProject: "other", sourceSession: "x", actor: null };
  await assert.rejects(listProjectSessions(input, closing), {
    code: "vibe64_project_sessions_project_closed",
    message: "books is closing, so none of its sessions can receive messages. Ask the person to open it."
  });
  const launched = [];
  const preview = { ...closing, launchTarget: { launchStatus: async (id) => { launched.push(id); return { previewTarget: {} }; } } };
  await assert.rejects(readProjectPreview(input, preview), {
    code: "vibe64_project_preview_project_closed",
    message: "books is closing, so its Preview is unavailable. Ask the person to open it."
  });
  assert.deepEqual(launched, [], "no Preview of a closing project is read");
  // A message keeps its own refusal.
  await assert.rejects(sendProjectMessage({ ...input, message: "Hello", messageId: "m-1" }, { ...books.messaging, assertOpen: closing.assertOpen }),
    { code: "vibe64_project_message_destination_closing" });
});
