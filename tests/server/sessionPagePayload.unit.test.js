// A session's assistant_changeover metadata records, for each AI engine, what it has received of the conversation: a
// fingerprint for every message, so it grows with the conversation, past a megabyte for a session open for months.
// Only the server reads it, from the store. The session list and a session's own read sent it to every page on every
// refresh: one list of two such sessions was 1.8 MB, all but 0.1 MB of it this record. Pages and the assistant's
// tools now receive every other metadata value as before, and the server's own session reads still carry it.
//
// Workspace preparation's state goes to pages as each session's workspaceSetup, with the record a successful run
// keeps of what it prepared (its recipe's digest, the tree's commits and digests, each step's digests, the managed
// resources' identity), which only the next preparation reads, to skip what it finds already prepared. No page reads
// it: pages receive the preparation's status, step, diagnostic and output, and the server's own reads keep the record.
//
// The preparation's output (its transcript, up to 32 KB of what its steps printed) is shown only for the session a
// page shows, from that session's own read; the list sent every session's to every page on every list refresh, about
// 34 KB a session. The list now carries each session's preparation without it, and a session's read keeps it.
//
// Other metadata records are the server's own too, and some grow with use: a team's main-chat messages waiting for
// approval (up to 200, with their texts), which pages read from their own answer; the Preview's launch baseline (every
// changed server-side file with a digest of its content); held and cancelled messages' delivery records; the session's
// connected copies and their recovery; a Preview restore; and Vibe64's note for the main chat's next message. No page
// reads them, so pages receive a session without them, and the server's reads keep them.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import test from "node:test";

import { Vibe64SessionRuntime } from "@local/vibe64-runtime/server/runtime";
import { writeWorkspaceSetupState } from "@local/vibe64-runtime/server/workspaceSetupState";
import { createSessionCatalogue } from "../../packages/vibe64-sessions/src/server/sessionCatalogue.js";
import { publicSession, publicSessionSummary } from "../../packages/vibe64-sessions/src/server/sessionResults.js";
import { projectRuntimeRoot, sourceMetadata, sourcePath, withTemporaryRoot } from "./vibe64TestHelpers.js";

const CHANGEOVER = "assistant_changeover";
const SESSION_IDS = ["months-long", "second"];

/** A delivery record as engines leave it after `messages` messages, each engine holding what it has received. */
function changeoverRecord(messages) {
  const received = Array.from({ length: messages }, (_, index) => ({
    id: `message-${String(index).padStart(6, "0")}`,
    fingerprint: `sha256:${String(index).padStart(64, "0")}`
  }));
  return JSON.stringify({
    lastEngine: "claude",
    engines: {
      claude: { received },
      codex: { received: received.slice(0, messages / 2) },
      opencode: { received: received.slice(0, messages / 4) }
    },
    retiredConversations: []
  });
}

/** A project of SESSION_IDS, each session given its records by `prepare(store, sessionId)`. */
async function projectWithSessions(targetRoot, prepare) {
  const runtime = new Vibe64SessionRuntime({
    inspectSourceByDefault: false,
    projectContextRoot: targetRoot,
    projectRuntimeRoot: projectRuntimeRoot(targetRoot),
    promptEnvironment: {}
  });
  for (const sessionId of SESSION_IDS) {
    await runtime.store.createSession({ metadata: sourceMetadata(targetRoot, sessionId), runtimeKind: "genesis", sessionId });
    await mkdir(sourcePath(targetRoot, sessionId), { recursive: true });
    await prepare(runtime.store, sessionId);
  }
  const catalogue = createSessionCatalogue({
    project: {
      createRuntimeWithoutSource: async () => runtime,
      developmentDatabasePolicy: async () => ({ creation: { canCreate: true }, limits: {} })
    },
    publishSessionChanged: async () => {},
    sessionPresence: { close() {} },
    terminals: { agentSessionState: async () => ({ ok: true, turn: { active: false } }) }
  });
  return { catalogue, runtime };
}

async function projectWithLongSessions(targetRoot) {
  const record = changeoverRecord(2000);
  const project = await projectWithSessions(targetRoot, (store, sessionId) => store.writeMetadataValue(sessionId, CHANGEOVER, record));
  return { ...project, record };
}

const PREPARED_RECORD = ["preparedSteps", "preparedTree", "recipeHash", "resourceIdentity"];
const digest = (digit) => `sha256:${String(digit).repeat(64)}`;

/** Workspace preparation as a successful run leaves it: its output, and its record of what it prepared. */
function preparedWorkspace(output) {
  return {
    status: "succeeded",
    startedAt: "2026-11-30T09:01:00.000Z",
    finishedAt: "2026-11-30T09:03:00.000Z",
    updatedAt: "2026-11-30T09:03:00.000Z",
    transcript: output,
    recipeHash: digest(1),
    resourceIdentity: "a".repeat(64),
    preparedSteps: [{ step: digest(2), inputs: digest(3) }, { step: digest(4), inputs: digest(5) }],
    preparedTree: {
      recipeHash: digest(1),
      commit: "b".repeat(40),
      changes: digest(6),
      connected: [{ name: "shop-lib", commit: "c".repeat(40), changes: digest(7) }]
    }
  };
}

test("the session list and a session's read carry no engine delivery record, which the server's reads keep", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { catalogue, record, runtime } = await projectWithLongSessions(targetRoot);

    const list = await catalogue.listSessions({ vibe64User: null });
    assert.equal(list.ok, true, list.error);
    assert.deepEqual(list.sessions.map(({ sessionId }) => sessionId), SESSION_IDS);
    for (const session of list.sessions) {
      assert.equal(Object.hasOwn(session.metadata, CHANGEOVER), false, `${session.sessionId} is listed without it`);
      assert.equal(session.metadata.source_kind, "session_clone", "the other metadata is listed as before");
    }
    const listBytes = Buffer.byteLength(JSON.stringify(list));
    assert.ok(listBytes < Buffer.byteLength(record), `the list of two (${listBytes} bytes) is smaller than one record (${Buffer.byteLength(record)})`);

    const detail = await catalogue.inspectSession(SESSION_IDS[0]);
    assert.equal(detail.ok, true, detail.error);
    assert.equal(Object.hasOwn(detail.metadata, CHANGEOVER), false, "a session's own read carries no record");
    assert.equal(detail.metadata.source_kind, "session_clone");

    // The server's readers (Goal, native replacement, temporary chats, changeover delivery) read the store's session.
    assert.equal((await runtime.getSessionWithoutSource(SESSION_IDS[0])).metadata[CHANGEOVER], record);
    assert.equal(await runtime.store.readMetadataValue(SESSION_IDS[0], CHANGEOVER), record);
  });
});

test("every page answer built from a session leaves the record out and the server's session as it was", () => {
  const record = changeoverRecord(8);
  const session = { sessionId: "main", metadata: { [CHANGEOVER]: record, branch: "main" }, agentRuns: [] };
  const shown = publicSession(session, { renewalAdvisory: null });
  assert.deepEqual(shown.metadata, { branch: "main" });
  assert.equal(shown.ok, true);
  assert.equal(session.metadata[CHANGEOVER], record, "the server's own session object is unchanged");
});

test("the archived list leaves the record out of any archived summary that holds one", async () => {
  const summaries = [
    { sessionId: "older", status: "archived", archivedAt: "2026-09-01T00:00:00Z", metadata: { [CHANGEOVER]: changeoverRecord(8), branch: "a" } },
    { sessionId: "newer", status: "archived", archivedAt: "2026-10-01T00:00:00Z", metadata: { branch: "b" } }
  ];
  const catalogue = createSessionCatalogue({
    project: { createRuntimeWithoutSource: async () => ({ listSessionSummaries: async () => summaries }) },
    publishSessionChanged: async () => {},
    sessionPresence: { close() {} },
    terminals: {}
  });
  for (const input of [{}, { sessionLimit: 30 }]) {
    const archived = await catalogue.listArchivedSessions(input);
    assert.equal(archived.ok, true, archived.error);
    assert.deepEqual(archived.sessions.map(({ sessionId, metadata }) => [sessionId, metadata]), [["newer", { branch: "b" }], ["older", { branch: "a" }]]);
  }
});

test("pages receive workspace preparation without its record of what it prepared, which the server's reads keep", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { catalogue, runtime } = await projectWithSessions(targetRoot, (store, sessionId) => (
      writeWorkspaceSetupState(store, sessionId, preparedWorkspace("added 1432 packages in 41s"))
    ));
    const list = await catalogue.listSessions({ vibe64User: null });
    assert.equal(list.ok, true, list.error);
    const detail = await catalogue.inspectSession(SESSION_IDS[0]);
    assert.equal(detail.ok, true, detail.error);
    const shown = [...list.sessions.map((session) => [`${session.sessionId} listed`, session.workspaceSetup]), ["a session's read", detail.workspaceSetup]];
    assert.equal(shown.length, SESSION_IDS.length + 1);
    for (const [where, setup] of shown) {
      assert.deepEqual(PREPARED_RECORD.filter((name) => Object.hasOwn(setup, name)), [], `${where} carries none of the record`);
      assert.equal(setup.status, "succeeded", `${where} carries its status`);
      assert.equal(setup.finishedAt, "2026-11-30T09:03:00.000Z", `${where} carries when it ended`);
    }
    assert.equal(detail.workspaceSetup.transcript, "added 1432 packages in 41s", "a session's read carries its output");

    // Workspace preparation and session status read the store's session, which keeps it.
    const server = (await runtime.getSessionWithoutSource(SESSION_IDS[0])).workspaceSetup;
    assert.deepEqual(PREPARED_RECORD.filter((name) => !Object.hasOwn(server, name)), [], "the server's read keeps the record");
    assert.deepEqual(server.preparedTree.connected.map(({ name }) => name), ["shop-lib"]);
  });
});

test("every page answer built from a session and an archived summary leave the preparation record out", () => {
  const setup = { status: "succeeded", transcript: "done", ...Object.fromEntries(PREPARED_RECORD.map((name) => [name, `${name} value`])) };
  const session = { sessionId: "main", metadata: { branch: "main" }, agentRuns: [], workspaceSetup: setup };
  assert.deepEqual(Object.keys(publicSession(session).workspaceSetup).sort(), ["status", "transcript"], "a session answer");
  assert.deepEqual(Object.keys(publicSessionSummary(session).workspaceSetup), ["status"], "a listed summary carries no output");
  assert.deepEqual(Object.keys(session.workspaceSetup).sort(), ["preparedSteps", "preparedTree", "recipeHash", "resourceIdentity", "status", "transcript"], "the server's own session is unchanged");
});

/** What a JSKIT app's preparation prints (install, migrations, a build), longer than the 32 KB its record keeps. */
function preparationOutput() {
  const migrations = Array.from({ length: 400 }, (_, index) => `Batch 1 run: migration 2026${String(index).padStart(4, "0")}_orders.js`);
  const assets = Array.from({ length: 400 }, (_, index) => `dist/assets/page-${index}.js    ${index + 3}.12 kB │ gzip: ${index + 1}.41 kB`);
  return ["$ npm ci", "added 1432 packages, and audited 1433 packages in 41s", ...migrations, "$ npm run build", ...assets].join("\n");
}

test("the session list carries each session's preparation without its output, which a session's own read keeps", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const output = preparationOutput();
    const failed = {
      status: "failed",
      currentLabel: "Build the app",
      diagnostic: "Build the app exited with code 1.",
      resourceAdmissionId: "0f8fad5b-d9cb-469f-a165-70867728950e",
      runtimes: ["nodejs"],
      startedAt: "2026-11-30T09:01:00.000Z",
      finishedAt: "2026-11-30T09:03:00.000Z",
      updatedAt: "2026-11-30T09:03:00.000Z",
      transcript: output
    };
    const { catalogue } = await projectWithSessions(targetRoot, (store, sessionId) => (
      writeWorkspaceSetupState(store, sessionId, sessionId === SESSION_IDS[0] ? failed : preparedWorkspace(output))
    ));
    const list = await catalogue.listSessions({ vibe64User: null });
    assert.equal(list.ok, true, list.error);
    for (const sessionId of SESSION_IDS) {
      const detail = await catalogue.inspectSession(sessionId);
      assert.equal(detail.ok, true, detail.error);
      assert.ok(detail.workspaceSetup.transcript.length > 30_000, `${sessionId}'s own read carries its output`);
      assert.ok(output.endsWith(detail.workspaceSetup.transcript.split("\n").at(-1)), "the output's latest lines");
      const { transcript, ...shown } = detail.workspaceSetup;
      void transcript;
      const listed = list.sessions.find((session) => session.sessionId === sessionId);
      assert.deepEqual(listed.workspaceSetup, shown, `${sessionId} is listed with everything else its read shows of it`);
    }
    const failedEntry = list.sessions.find((session) => session.sessionId === SESSION_IDS[0]).workspaceSetup;
    assert.deepEqual([failedEntry.status, failedEntry.diagnostic, failedEntry.runtimes], ["failed", failed.diagnostic, ["nodejs"]]);
    const listBytes = Buffer.byteLength(JSON.stringify(list));
    const outputBytes = Buffer.byteLength(JSON.stringify((await catalogue.inspectSession(SESSION_IDS[1])).workspaceSetup.transcript));
    assert.ok(listBytes < outputBytes, `the list of two (${listBytes} bytes) is smaller than one session's output (${outputBytes})`);
  });
});

const AT = "2026-11-30T09:20:00.000Z";
// Each record as its writer leaves it (mainChatApprovals.js, outputTargetMetadata.js, heldMessageRecords.js,
// assistantRoutingRequests.js, projectRepository.js, sessionSourceRecovery.js, mainChatNote.js).
const SERVER_ONLY_RECORDS = Object.freeze({
  main_chat_approvals: JSON.stringify({ schemaVersion: 1, entries: Array.from({ length: 3 }, (_, index) => ({
    id: `approval-${index}-0123456789`,
    sender: { id: "sam", username: "sam", displayName: "Sam Lee" },
    text: "Please make the order list sortable by delivery date, newest first.",
    steer: false,
    status: "approved",
    revision: 1,
    createdAt: AT,
    updatedAt: AT,
    error: ""
  })) }),
  output_target_restart_baseline: JSON.stringify({
    dirtyEntries: ["server/orders/orderService.js", "server/orders/orderRoutes.js"].map((file) => `${file}\t${"d".repeat(64)}`),
    dirtySignature: "e".repeat(64),
    head: "f".repeat(40),
    rules: { exclude: [], include: ["server/**"], label: "server-side files", reason: "server_source_changed", version: 1 },
    version: 1
  }),
  held_agent_messages: JSON.stringify({ schemaVersion: 1, entries: [{ messageId: "message-1", status: "waiting", at: AT }] }),
  assistant_cancelled_messages: JSON.stringify([{ messageId: "message-2", at: AT }]),
  connected_copies: JSON.stringify({
    "shop-lib": { repository: "example/shop-lib", branch: "main", path: "/workspace/connected/shop-lib", baseCommit: "a".repeat(40), canonicalCommit: "a".repeat(40) }
  }),
  connected_copies_recovery: JSON.stringify({ "shop-lib": {
    baseCommit: "a".repeat(40),
    branch: "main",
    branchBundleArtifact: "recovery/connected-shop-lib.bundle",
    dirty: true,
    head: "b".repeat(40),
    patchArtifact: "recovery/connected-shop-lib.patch",
    repository: "example/shop-lib",
    sourcePath: "/workspace/connected/shop-lib",
    untrackedArtifact: "",
    untrackedCount: 0
  } }),
  output_target_preview_restore: JSON.stringify({ testTargetId: "test-app", target: { id: "app", label: "App", outputParameters: {} } }),
  main_chat_note: "Vibe64 updated this session to the saved version while you were working.",
  plan_queue_queuers: JSON.stringify({ schemaVersion: 1, entries: [{
    id: "11111111-2222-4333-8444-555555555555",
    chat: "",
    queuedBy: { id: "sam", username: "sam", displayName: "Sam Lee", email: "sam@example.com", role: "member" },
    from: { projectSlug: "shop", sessionId: "older", sessionName: "Older work" }
  }] })
});

test("the session list and a session's read carry none of the metadata records only the server reads, which its reads keep", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const { catalogue, runtime } = await projectWithSessions(targetRoot, async (store, sessionId) => {
      for (const [name, value] of Object.entries(SERVER_ONLY_RECORDS)) await store.writeMetadataValue(sessionId, name, value);
    });
    const list = await catalogue.listSessions({ vibe64User: null });
    assert.equal(list.ok, true, list.error);
    const detail = await catalogue.inspectSession(SESSION_IDS[0]);
    assert.equal(detail.ok, true, detail.error);
    const archived = publicSessionSummary({ sessionId: "older", status: "archived", metadata: { ...SERVER_ONLY_RECORDS, branch: "a" } });
    const shown = [...list.sessions.map((session) => [`${session.sessionId} listed`, session.metadata]),
      ["a session's read", detail.metadata], ["an archived summary", archived.metadata],
      ["a session answer", publicSession({ sessionId: "main", metadata: { ...SERVER_ONLY_RECORDS, branch: "b" } }).metadata]];
    for (const [where, metadata] of shown) {
      assert.deepEqual(Object.keys(SERVER_ONLY_RECORDS).filter((name) => Object.hasOwn(metadata, name)), [], `${where} carries none of them`);
    }
    for (const session of [...list.sessions, detail]) assert.equal(session.metadata.source_kind, "session_clone", "the other metadata as before");

    // Approvals, the Preview's restart check, delivery checks, connected copies, the chat's note and the plan queue's
    // queuers read the store.
    const server = (await runtime.getSessionWithoutSource(SESSION_IDS[0])).metadata;
    for (const [name, value] of Object.entries(SERVER_ONLY_RECORDS)) {
      assert.equal(server[name], value, `the server's read keeps ${name}`);
      assert.equal(await runtime.store.readMetadataValue(SESSION_IDS[0], name), value);
    }
  });
});
