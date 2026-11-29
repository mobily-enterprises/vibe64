// A session's assistant_changeover metadata records, for each AI engine, what it has received of the conversation: a
// fingerprint for every message, so it grows with the conversation, past a megabyte for a session open for months.
// Only the server reads it, from the store. The session list and a session's own read sent it to every page on every
// refresh: one list of two such sessions was 1.8 MB, all but 0.1 MB of it this record. Pages and the assistant's
// tools now receive every other metadata value as before, and the server's own session reads still carry it.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import test from "node:test";

import { Vibe64SessionRuntime } from "@local/vibe64-runtime/server/runtime";
import { createSessionCatalogue } from "../../packages/vibe64-sessions/src/server/sessionCatalogue.js";
import { publicSession } from "../../packages/vibe64-sessions/src/server/sessionResults.js";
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

async function projectWithLongSessions(targetRoot) {
  const runtime = new Vibe64SessionRuntime({
    inspectSourceByDefault: false,
    projectContextRoot: targetRoot,
    projectRuntimeRoot: projectRuntimeRoot(targetRoot),
    promptEnvironment: {}
  });
  const record = changeoverRecord(2000);
  for (const sessionId of SESSION_IDS) {
    await runtime.store.createSession({ metadata: sourceMetadata(targetRoot, sessionId), runtimeKind: "genesis", sessionId });
    await mkdir(sourcePath(targetRoot, sessionId), { recursive: true });
    await runtime.store.writeMetadataValue(sessionId, CHANGEOVER, record);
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
  return { catalogue, record, runtime };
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
