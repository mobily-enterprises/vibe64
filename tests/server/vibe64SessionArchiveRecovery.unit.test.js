import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { configurePlannedRestart, plannedRestart } from "@local/vibe64-core/server/plannedRestart";
import { createSessionsService as createService } from "./vibe64SessionsTestHelpers.js";
import { createSessionArchiveKind } from "../../packages/vibe64-ai-tasks/src/server/kinds/sessionArchive.js";

function fixture(operation = null) {
  const events = [];
  const calls = [];
  const session = { sessionId: "session-a", sourceReady: true, status: "active", metadata: {} };
  if (operation) {
    session.metadata.session_archive_operation = JSON.stringify(operation);
    session.metadata.session_closing_reason = "archived";
  }
  // Each session lock by its name, as the store keeps them: the archive takes the repository lock, then agent-write.
  const busy = new Set();
  const runtime = {
    store: {
      async assertSessionNotPinned(sessionId) { assert.equal(sessionId, session.sessionId); },
      async listSessionsForRenewal() { return [structuredClone(session)]; },
      async listSessionConversations() { return []; },
      async writeMetadataValue(_id, key, value) { session.metadata[key] = value; },
      async recoverSessionArchives() { return { failures: [], recovered: [] }; },
      async runSessionExclusive(_id, name, run) {
        if (busy.has(name)) return { acquired: false };
        busy.add(name);
        try { return { acquired: true, value: await run() }; }
        finally { busy.delete(name); }
      }
    },
    async getSession() { return structuredClone(session); },
    getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async listSessionSummaries() { return [structuredClone(session)]; },
    async markSessionClosing() {
      session.metadata.session_closing_reason = "archived";
      return structuredClone(session);
    },
    async clearSessionClosing() {
      delete session.metadata.session_closing_reason;
      return structuredClone(session);
    },
    async archiveSession() { calls.push("source"); session.status = "archived"; return structuredClone(session); }
  };
  const terminals = { async closeSessionTerminals() { calls.push("stop"); } };
  const project = {
    async createRuntime() { return runtime; },
    createRuntimeWithoutSource(options) { return this.createRuntime(options); },
    async releaseSessionResources() { calls.push("resources"); return { ok: true }; }
  };
  const service = () => createService({
    project, terminals,
    publishSessionChanged: async (_id, event) => { events.push(event); }
  });
  return { calls, events, project, runtime, service, session, terminals };
}

/** The refusal saved as the session's failed archive, from its first step, and announced to the page. */
function assertSavedRefusal(f, code, error) {
  const operation = JSON.parse(f.session.metadata.session_archive_operation);
  assert.equal(operation.status, "failed");
  assert.equal(operation.phase, "stopping");
  assert.equal(operation.code, code);
  assert.equal(operation.error, error);
  const announced = f.events.at(-1);
  assert.equal(announced.reason, "session-archive-failed");
  assert.equal(announced.payload.archiveError, error);
}

test("ordinary archive preserves the visible predecessor of a failed renewal", async () => {
  const f = fixture();
  const successor = {
    sessionId: "renewal-successor", status: "renewal_pending",
    metadata: { renewal_id: "renewal-1", renewed_from: "session-a" }
  };
  f.runtime.store.listSessionsForRenewal = async () => [f.session, successor];
  const blocked = await f.service().archiveSession("session-a", {});
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "vibe64_session_renewal_blocks_archive");
  assert.match(blocked.error, /Retry/u);
  assert.match(blocked.error, /Cancel renewal/u);
  assert.deepEqual(f.calls, []);
  assert.equal(f.session.status, "active");
  assert.equal(f.session.metadata.session_closing_reason, undefined);
  // The refusal is saved with the session, so it shows with Retry archive and Fix it with AI.
  assertSavedRefusal(f, "vibe64_session_renewal_blocks_archive", blocked.error);
  assert.equal(successor.status, "renewal_pending");

  // Cancelling the renewal discards its private successor.
  f.runtime.store.listSessionsForRenewal = async () => [f.session];
  assert.equal((await f.service().archiveSession("session-a", {})).ok, true);
});

for (const [phase, expected] of [
  ["stopping", ["stop", "resources", "source"]],
  ["resources", ["resources", "source"]],
  ["source", ["source"]]
]) {
  test(`a fresh service resumes a persisted archive at ${phase}`, async () => {
    const f = fixture({ status: "running", phase, startedAt: "2026-09-11T00:00:00Z" });
    const result = await f.service().resumeSessionArchives();
    assert.deepEqual(result.failures, []);
    assert.deepEqual(f.calls, expected);
    assert.deepEqual(f.events.map(e => e.reason), ["session-archiving", ...expected.slice(1).map(() => "session-archive-progress"), "session-archived"]);
    assert.ok(f.events.every(e => e.payload.clientRefresh.includeList));
  });
}

test("failure is durable, announced, and not repeatedly retried at startup", async () => {
  const f = fixture({ status: "running", phase: "resources" });
  f.project.releaseSessionResources = async () => { throw new Error("Database dump failed"); };
  const report = await f.service().resumeSessionArchives();
  assert.equal(report.failures.length, 1);
  const operation = JSON.parse(f.session.metadata.session_archive_operation);
  assert.equal(operation.status, "failed");
  assert.equal(operation.error, "Database dump failed");
  assert.equal(f.session.metadata.session_closing_reason, undefined);
  assert.equal(f.events.at(-1).reason, "session-archive-failed");
  assert.equal(f.events.at(-1).payload.archiveError, "Database dump failed");
  f.events.length = 0;
  await f.service().resumeSessionArchives();
  assert.deepEqual(f.events, []);
  f.project.releaseSessionResources = async () => { f.calls.push("resources"); return { ok: true }; };
  assert.equal((await f.service().archiveSession("session-a", {})).ok, true);
  assert.deepEqual(f.calls, ["stop", "resources", "source"]);
});

test("an unreadable archive marker is reported per session and recovery continues", async () => {
  const f = fixture({ status: "running", phase: "source" });
  const corrupt = { sessionId: "session-corrupt", sourceReady: true, status: "active",
    metadata: { session_archive_operation: "{not json", session_closing_reason: "archived" } };
  f.runtime.listSessionSummaries = async () => [structuredClone(corrupt), structuredClone(f.session)];
  const report = await f.service().resumeSessionArchives();
  assert.deepEqual(report.failures.map(({ sessionId, code }) => ({ sessionId, code })),
    [{ sessionId: "session-corrupt", code: "vibe64_session_archive_state_invalid" }]);
  assert.deepEqual(f.calls, ["source"]);
  assert.equal(f.session.status, "archived");
});

test("archiving refuses an archive marker with an unknown phase and keeps it", async () => {
  const f = fixture({ status: "running", phase: "elsewhere" });
  const marker = f.session.metadata.session_archive_operation;
  const result = await f.service().archiveSession("session-a", {});
  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_session_archive_state_invalid");
  assert.match(result.error, /recovery evidence was preserved/u);
  assert.equal(f.session.metadata.session_archive_operation, marker);
  assert.deepEqual(f.calls, []);
});

test("structured cleanup refusal never removes source", async () => {
  const f = fixture();
  f.project.releaseSessionResources = async () => ({ ok: false, error: "Cleanup refused" });
  const response = await f.service().archiveSession("session-a", {});
  assert.equal(response.ok, false);
  assert.deepEqual(f.calls, ["stop"]);
  assert.equal(f.session.status, "active");
});

test("an interrupted archive publication announces completion after recovery", async () => {
  const f = fixture();
  f.runtime.store.recoverSessionArchives = async () => ({ failures: [], recovered: ["already-detached"] });
  await f.service().resumeSessionArchives();
  assert.deepEqual(f.events.map(e => e.reason), ["session-archived"]);
});

test("a closed session that cannot be published is reported while open sessions still resume", async () => {
  const f = fixture({ status: "running", phase: "source" });
  const unpublished = { code: "vibe64_session_archive_write_failed", error: "Cannot archive Vibe64 session closed-a: tar failed",
    ok: false, sessionId: "closed-a" };
  f.runtime.store.recoverSessionArchives = async () => ({ failures: [unpublished], recovered: ["closed-b"] });
  const report = await f.service().resumeSessionArchives();
  assert.deepEqual(report.failures, [unpublished]);
  assert.deepEqual(f.calls, ["source"]);
  assert.equal(f.session.status, "archived");
  assert.equal(f.events[0].reason, "session-archived");
  assert.equal(f.events.at(-1).reason, "session-archived");
});

test("stale archive markers from before stage recording are resumed", async () => {
  const f = fixture();
  f.session.metadata.session_closing_reason = "archived";
  await f.service().resumeSessionArchives();
  assert.deepEqual(f.calls, ["stop", "resources", "source"]);
});

test("SIGKILL leaves durable progress and a fresh runtime recovers through the stale writer lock", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const { Vibe64SessionRuntime } = await import("../../packages/vibe64-runtime/src/server/runtime.js");
  const root = await mkdtemp(join(tmpdir(), "vibe64-archive-crash-"));
  const options = { projectContextRoot: root, projectRuntimeRoot: join(root, "state"), inspectSourceByDefault: false };
  try {
    const killed = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { Vibe64SessionRuntime } from ${JSON.stringify(new URL("../../packages/vibe64-runtime/src/server/runtime.js", import.meta.url).href)};
      const runtime = new Vibe64SessionRuntime(${JSON.stringify(options)});
      await runtime.store.createSession({ sessionId: "interrupted", runtimeKind: "genesis", metadata: { source_creation_failed: "yes" } });
      await runtime.store.runSessionExclusive("interrupted", "agent-write-mode", async () => {
        await runtime.store.writeMetadataValue("interrupted", "session_archive_operation", JSON.stringify({ status: "running", phase: "stopping" }));
        await runtime.markSessionClosing("interrupted", { reason: "archived" });
        process.kill(process.pid, "SIGKILL");
      });
    `], { encoding: "utf8" });
    assert.equal(killed.signal, "SIGKILL", killed.stderr);
    const runtime = new Vibe64SessionRuntime(options);
    const events = [];
    const service = createService({
      project: { createRuntime: async () => runtime, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
      terminals: { closeSessionTerminals: async () => ({ ok: true }) },
      publishSessionChanged: async (_id, event) => { events.push(event.reason); }
    });
    const recovered = await service.resumeSessionArchives();
    assert.deepEqual(recovered.failures, []);
    assert.equal((await runtime.getSession("interrupted")).archived, true);
    assert.deepEqual(events, ["session-archiving", "session-archive-progress", "session-archive-progress", "session-archived"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("phase announcements follow durable progress before the next slow operation", async () => {
  const f = fixture();
  f.project.releaseSessionResources = async () => {
    assert.equal(JSON.parse(f.session.metadata.session_archive_operation).phase, "resources");
    assert.equal(f.events.at(-1).reason, "session-archive-progress");
    return { ok: true };
  };
  f.runtime.archiveSession = async () => {
    assert.equal(JSON.parse(f.session.metadata.session_archive_operation).phase, "source");
    assert.equal(f.events.filter(e => e.reason === "session-archive-progress").length, 2);
    return f.session;
  };
  assert.equal((await f.service().archiveSession("session-a", {})).ok, true);
});

test("the archive's stopping phase removes the session's command helpers with its runtime", async () => {
  const f = fixture();
  f.terminals.removeSessionCommandHelpers = async (sessionId, { runtime }) => {
    assert.equal(sessionId, "session-a");
    assert.equal(runtime, f.runtime);
    f.calls.push("helpers");
  };
  assert.equal((await f.service().archiveSession("session-a", {})).ok, true);
  assert.deepEqual(f.calls, ["stop", "helpers", "resources", "source"]);
});

// A chat whose Close was interrupted (the person's, or an old repair chat a state upgrade handed to
// Close), beside an open chat that the archive keeps with the session.
function withClosingChat(f) {
  const chats = { records: [{ conversationId: "closing-chat", state: "closing" }, { conversationId: "open-chat" }] };
  f.runtime.store.listSessionConversations = async () => structuredClone(chats.records);
  return chats;
}

test("archive finishes an interrupted Close through its engine before the session's work stops", async () => {
  const f = fixture();
  const chats = withClosingChat(f);
  f.terminals.finishInterruptedClosesBeforeArchive = async (sessionId, { runtime }) => {
    assert.equal(sessionId, "session-a");
    assert.equal(runtime, f.runtime);
    // The session is not closing yet, so Close can still start the chat's engine.
    assert.equal(f.session.metadata.session_closing_reason, undefined);
    f.calls.push("finish-closes");
    chats.records = chats.records.filter(record => record.state !== "closing");
    return { finished: 1, ok: true };
  };
  assert.equal((await f.service().archiveSession("session-a", {})).ok, true);
  assert.deepEqual(f.calls, ["finish-closes", "stop", "resources", "source"]);
  assert.equal(f.session.status, "archived");
});

test("a Close that cannot finish keeps the session open and unmarked for Archive's retry", async () => {
  const f = fixture();
  withClosingChat(f);
  f.terminals.finishInterruptedClosesBeforeArchive = async () => {
    f.calls.push("finish-closes");
    throw Object.assign(new Error("A chat in this session could not finish closing: Codex is not signed in. Resolve that, then try again."),
      { code: "vibe64_conversation_close_unfinished", retryable: true });
  };
  const failed = await f.service().archiveSession("session-a", {});
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "vibe64_conversation_close_unfinished");
  assert.match(failed.error, /Codex is not signed in/u);
  assert.deepEqual(f.calls, ["finish-closes"]);
  assert.equal(f.session.status, "active");
  assertSavedRefusal(f, "vibe64_conversation_close_unfinished", failed.error);
  assert.equal(f.session.metadata.session_closing_reason, undefined);

  // A chat that is closing again after its Close finished is never packed into the archive either.
  f.terminals.finishInterruptedClosesBeforeArchive = async () => { f.calls.push("finish-closes"); return { finished: 1, ok: true }; };
  const raced = await f.service().archiveSession("session-a", {});
  assert.equal(raced.ok, false);
  assert.equal(raced.code, "vibe64_conversation_close_unfinished");
  assert.match(raced.error, /Retry Archive session/u);
  assert.equal(f.session.status, "active");
  assertSavedRefusal(f, "vibe64_conversation_close_unfinished", raced.error);
});

// Every refusal a person can hit, and a failure while the archive ran: each is saved in plain words, Fix it with AI
// is given it with the session's state, its check says what would still refuse, and Retry archive finishes.
for (const [name, block, unblock] of [
  ["an unfinished renewal", (f) => {
    const successor = { sessionId: "renewal-successor", status: "renewal_pending", metadata: { renewed_from: "session-a" } };
    f.runtime.store.listSessionsForRenewal = async () => [f.session, successor];
  }, (f) => { f.runtime.store.listSessionsForRenewal = async () => [f.session]; }],
  ["workspace preparation running", (f) => { f.terminals.workspaceSetupIsRunning = () => true; },
    (f) => { f.terminals.workspaceSetupIsRunning = () => false; }],
  ["a pin", (f) => {
    f.runtime.store.assertSessionNotPinned = async () => {
      throw Object.assign(new Error("Unpin this session before archiving it."), { code: "vibe64_session_pinned" });
    };
  }, (f) => { f.runtime.store.assertSessionNotPinned = async () => {}; }],
  ["a chat that cannot finish closing", (f) => {
    withClosingChat(f);
    f.terminals.finishInterruptedClosesBeforeArchive = async () => {
      throw Object.assign(new Error("A chat in this session could not finish closing: Codex is not signed in."),
        { code: "vibe64_conversation_close_unfinished" });
    };
  }, (f) => {
    f.runtime.store.listSessionConversations = async () => [];
    f.terminals.finishInterruptedClosesBeforeArchive = async () => ({ finished: 1, ok: true });
  }],
  ["the session's assistant writing", (f) => {
    f.runtime.store.runSessionExclusive = async () => ({ acquired: false, blockingOperation: "agent-turn" });
  }, (f) => { delete f.runtime.store.runSessionExclusive; }],
  ["a failure while releasing resources", (f) => {
    f.project.releaseSessionResources = async () => { throw new Error("Database dump failed: disk full"); };
  }, (f) => { f.project.releaseSessionResources = async () => { f.calls.push("resources"); return { ok: true }; }; }]
]) {
  test(`an archive stopped by ${name} shows its reason, Fix it with AI gets it, and Retry archive finishes`, async () => {
    const f = fixture();
    const exclusive = f.runtime.store.runSessionExclusive;
    block(f);
    const service = f.service();
    const stopped = await service.archiveSession("session-a", {});
    assert.equal(stopped.ok, false);
    assert.ok(stopped.error);
    const operation = JSON.parse(f.session.metadata.session_archive_operation);
    assert.equal(operation.status, "failed");
    assert.equal(operation.error, stopped.error);
    assert.equal(f.events.at(-1).reason, "session-archive-failed");
    assert.equal(f.session.metadata.session_closing_reason, undefined, "the session goes back to work");

    const kind = createSessionArchiveKind({ sessions: service });
    const problem = await kind.problem({ sessionId: "session-a" }, {});
    assert.equal(problem.summary, stopped.error.split("\n")[0]);
    const brief = kind.brief(problem);
    assert.ok(brief.includes(`Error: ${stopped.error}`), "the AI gets the saved error");
    assert.match(brief, /Archive stopped while /u);
    assert.match(brief, /Session source \(.*\): /u);
    assert.match(brief, /Workspace preparation running: (yes|no)/u);

    unblock(f);
    if (!f.runtime.store.runSessionExclusive) f.runtime.store.runSessionExclusive = exclusive;
    assert.deepEqual(await kind.check.run({ sessionId: "session-a" }), {
      passed: true, message: "Nothing stops the archive now. Choose Retry archive to finish it."
    });
    const retried = await service.archiveSession("session-a", {});
    assert.equal(retried.ok, true);
    assert.equal(f.session.status, "archived");
  });
}

test("Fix it with AI's check names what would still refuse the archive, and a closed session's fix runs elsewhere", async () => {
  const f = fixture();
  f.terminals.workspaceSetupIsRunning = () => true;
  const service = f.service();
  await service.archiveSession("session-a", {});
  const kind = createSessionArchiveKind({ sessions: service });
  const check = await kind.check.run({ sessionId: "session-a" });
  assert.equal(check.passed, false);
  assert.match(check.diagnostic, /Workspace preparation is still running/u);
  // An open session's archive is fixed in that session, not from another one.
  await assert.rejects(kind.problem({ sessionId: "session-b" }, { sessionId: "session-a" }), /fix its archive with Fix it with AI in that session/u);

  // Past its recovery an archive keeps the session closed, where no AI works: its fix runs from another session.
  f.session.metadata.session_archive_operation = JSON.stringify({ status: "failed", phase: "source", error: "EACCES: permission denied" });
  f.session.metadata.session_closing_reason = "archived";
  await assert.rejects(kind.problem({ sessionId: "session-a" }, {}), (error) => {
    assert.equal(error.code, "vibe64_ai_task_archive_session_closed");
    assert.match(error.message, /another open session/u);
    return true;
  });
});

test("a planned restart's refusal is saved with its reason, Fix it with AI gets it, and Retry archive finishes after it", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-archive-restart-"));
  const BOOT = "0b4c5e2a-1d7f-4c39-9a51-6f2b8d0e7c11";
  const restartAt = Date.parse("2026-11-26T07:40:00.000Z");
  try {
    const noticeFile = path.join(root, "notice.json");
    await writeFile(noticeFile, JSON.stringify({
      schema: "vibe64.planned-restart.v1", id: "archive-restart", restartAt: new Date(restartAt).toISOString(),
      expiresAt: new Date(restartAt + 3 * 60_000).toISOString(), reason: "Platform update", bootId: BOOT
    }));
    const reader = configurePlannedRestart({ noticeFile, recordsRoot: path.join(root, "records"), now: () => restartAt - 60_000,
      bootId: () => BOOT, pollMs: 0 });
    await reader.start();
    const f = fixture();
    const service = f.service();
    const refused = await service.archiveSession("session-a", {});
    assert.equal(refused.ok, false);
    assert.match(refused.error, /restarts at 07:40 UTC/u);
    const operation = JSON.parse(f.session.metadata.session_archive_operation);
    assert.equal(operation.status, "failed");
    assert.equal(operation.code, refused.code);
    assert.equal(operation.error, refused.error);
    assert.deepEqual(f.calls, [], "nothing of the session was touched");
    const kind = createSessionArchiveKind({ sessions: service });
    assert.ok(kind.brief(await kind.problem({ sessionId: "session-a" }, {})).includes(`Error: ${refused.error}`));
    assert.match((await kind.check.run({ sessionId: "session-a" })).diagnostic, /restarts at 07:40 UTC/u);

    // The restart is over.
    await plannedRestart().stop();
    configurePlannedRestart({});
    assert.equal((await kind.check.run({ sessionId: "session-a" })).passed, true);
    assert.equal((await service.archiveSession("session-a", {})).ok, true);
    assert.equal(f.session.status, "archived");
  } finally {
    await plannedRestart().stop();
    configurePlannedRestart({});
    await rm(root, { force: true, recursive: true });
  }
});
