import assert from "node:assert/strict";
import { mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { createSessionsService as createService } from "./vibe64SessionsTestHelpers.js";
import { Vibe64SessionsFeature } from "../../packages/vibe64-sessions/src/server/Vibe64SessionsFeature.js";
import { prepareNothingForArchive } from "../../packages/vibe64-sessions/src/server/sessionArchive.js";
import { runVibe64AgentWriteExclusive } from "@local/vibe64-runtime/server/agentWriteLock";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { Vibe64SessionRuntime } from "../../packages/vibe64-runtime/src/server/runtime.js";
import { withTemporaryRoot } from "./vibe64TestHelpers.js";
import { retireNativeConversation } from "@jskit-ai/assistant-core/server/native-history";
import { installVibe64ManagedExecutionProvider } from "@local/vibe64-execution/server";

function archiveFixture(phase = "", archivePreparation = prepareNothingForArchive) {
  const calls = [];
  const session = { sessionId: "session-a", status: "active", sourceReady: true, metadata: {} };
  if (phase) {
    session.metadata.session_closing_reason = "archived";
    session.metadata.session_archive_operation = JSON.stringify({ status: "running", phase });
  }
  // Like the store, each lock name is its own lock: holding one never refuses another.
  const busy = new Set();
  const runtime = {
    store: {
      async assertSessionNotPinned(sessionId) { assert.equal(sessionId, session.sessionId); },
      async listSessionConversations() { return []; },
      async listSessionsForRenewal() { return []; },
      async writeMetadataValue(_id, key, value) { session.metadata[key] = value; },
      async runSessionExclusive(_id, name, operation) {
        if (busy.has(name)) return { acquired: false };
        busy.add(name);
        try { return { acquired: true, value: await operation() }; }
        finally { busy.delete(name); }
      }
    },
    async getSession() { return structuredClone(session); },
    getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async markSessionClosing() {
      session.metadata.session_closing_reason = "archived";
      return structuredClone(session);
    },
    async clearSessionClosing() { delete session.metadata.session_closing_reason; },
    async archiveSession() {
      calls.push("archive");
      session.status = "archived";
      return structuredClone(session);
    }
  };
  const service = createService({
    archivePreparation,
    project: {
      async createRuntime() { return runtime; },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); },
      async releaseSessionResources() { calls.push("resources"); return { ok: true }; }
    },
    terminals: {
      async closeSessionTerminals() {
        calls.push("stop");
        session.metadata.final_answer_saved = "yes";
      }
    }
  });
  return { calls, runtime, service, session };
}

test("ordinary archival has no preparation policy unless a host registers it", async () => {
  const f = archiveFixture();
  assert.equal((await f.service.archiveSession("session-a", {})).ok, true);
  assert.deepEqual(f.calls, ["stop", "resources", "archive"]);
  await assert.rejects(() => Vibe64SessionsFeature.setup({ archivePreparation: {} }, {}), /function or null/u);
});

test("preparation sees stopped, current session state before resource and source removal", async () => {
  const f = archiveFixture("", async ({ phase, runtime, session }) => {
    assert.equal(phase, "stopping");
    assert.equal(runtime, f.runtime);
    assert.equal(session.metadata.final_answer_saved, "yes");
    assert.equal(session.metadata.session_closing_reason, "archived");
    f.calls.push("prepare");
    await runtime.store.writeMetadataValue(session.sessionId, "prepared", "yes");
  });
  const result = await f.service.archiveSession("session-a", {});
  assert.equal(result.ok, true);
  assert.equal(result.metadata.prepared, "yes");
  assert.deepEqual(f.calls, ["stop", "prepare", "resources", "archive"]);
});

for (const failure of ["throw", "result"]) {
  test(`preparation ${failure} preserves source and supports an explicit retry`, async () => {
    let failing = true;
    const f = archiveFixture("", async () => {
      if (!failing) return undefined;
      if (failure === "throw") throw new Error("History could not be preserved");
      return { ok: false, error: "History could not be preserved" };
    });
    const failed = await f.service.archiveSession("session-a", {});
    assert.equal(failed.ok, false);
    assert.match(failed.error, /History could not be preserved/u);
    assert.equal(f.session.status, "active");
    assert.equal(JSON.parse(f.session.metadata.session_archive_operation).status, "failed");
    assert.deepEqual(f.calls, ["stop"]);
    failing = false;
    assert.equal((await f.service.archiveSession("session-a", {})).ok, true);
    assert.deepEqual(f.calls, ["stop", "stop", "resources", "archive"]);
  });
}

for (const phase of ["resources", "source"]) {
  test(`preparation is repeatable when an archive resumes at ${phase}`, async () => {
    const f = archiveFixture(phase, async (context) => {
      assert.equal(context.phase, phase);
      f.calls.push("prepare");
    });
    assert.equal((await f.service.archiveSession("session-a", {})).ok, true);
    assert.deepEqual(f.calls, phase === "resources"
      ? ["prepare", "resources", "archive"] : ["prepare", "archive"]);
  });
}

test("preparation stays inside the session agent-write lock", { timeout: 10_000 }, async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = archiveFixture("", async () => {
    f.calls.push("prepare");
    entered.resolve();
    await release.promise;
  });
  const archiving = f.service.archiveSession("session-a", {});
  await Promise.race([entered.promise, archiving.then(result => assert.fail(
    `Archiving returned before preparation entered: ${JSON.stringify(result)}`))]);
  try {
    // A competing writer takes the agent-write lock the way every writer does.
    const competing = await runVibe64AgentWriteExclusive(f.runtime, "session-a", () => {
      throw new Error("A competing writer entered preparation");
    });
    assert.equal(competing.acquired, false);
    assert.equal(competing.value.code, "vibe64_agent_write_mode_busy");
    // Any other lock stays free: the refusal above is the agent-write lock's.
    assert.deepEqual(await f.runtime.store.runSessionExclusive("session-a", "another-lock", () => "free"),
      { acquired: true, value: "free" });
    assert.deepEqual(f.calls, ["stop", "prepare"]);
  } finally {
    release.resolve();
  }
  assert.equal((await archiving).ok, true);
});

async function storedFixture(root, { publish = true } = {}) {
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state") });
  await store.createSession({ sessionId: "session-a", runtimeKind: "genesis",
    metadata: { codex_conversation_id: "native-thread-a", private_storage_binding: "preserve-me" } });
  await store.writeConversationUserMessage("session-a", { text: "Keep this history", messageId: "message-a" });
  await store.writeArtifact("session-a", "recovery.txt", "Keep this recovery");
  if (publish) {
    await store.writeStatus("session-a", "archived");
    await store.publishSessionArchive("session-a");
  }
  return store;
}

test("host capacity checks run before extraction and replacement without changing the published archive on refusal", async () => {
  await withTemporaryRoot(async (root) => {
    const store = await storedFixture(root);
    const archived = await store.readSession("session-a");
    const original = await readFile(archived.archivePath);
    let opened = false;
    await assert.rejects(store.withArchivedSession("session-a", () => { opened = true; }, {
      beforeWork: async ({ stage, archivePath }) => {
        assert.equal(stage, "extract");
        assert.equal(archivePath, archived.archivePath);
        throw new Error("No extraction capacity");
      }
    }), /No extraction capacity/u);
    assert.equal(opened, false);
    const stages = [];
    await assert.rejects(store.pruneArchivedSessionArtifacts("session-a", {
      relativePaths: ["recovery.txt"], beforePrune: async () => ({ ok: true }),
      beforeWork: async ({ stage, sessionRoot }) => {
        stages.push(stage);
        if (stage === "publish") {
          assert.ok(sessionRoot.startsWith(root));
          throw new Error("No replacement capacity");
        }
      }
    }), /No replacement capacity/u);
    assert.deepEqual(stages, ["extract", "publish"]);
    assert.deepEqual(await readFile(archived.archivePath), original);
    await store.withArchivedSession("session-a", async (session) => {
      assert.equal(await readFile(path.join(session.artifactsRoot, "recovery.txt"), "utf8"), "Keep this recovery");
    });
  });
});

test("preparation writes survive real archive publication without changing the session format", async () => {
  await withTemporaryRoot(async (root) => {
    const runtime = new Vibe64SessionRuntime({ promptEnvironment: process.env, projectContextRoot: root,
      projectRuntimeRoot: path.join(root, "state"), inspectSourceByDefault: false });
    await runtime.store.createSession({ sessionId: "session-a", runtimeKind: "genesis",
      metadata: { source_creation_failed: "yes" } });
    const service = createService({
      archivePreparation: async ({ runtime, session }) => {
        await runtime.store.writeArtifact(session.sessionId, "archive-evidence.txt", "preserved");
      },
      project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
      terminals: { async closeSessionTerminals() {
        await runtime.store.writeConversationUserMessage("session-a", { text: "Preserve final history" });
      } }
    });
    const result = await service.archiveSession("session-a", {});
    assert.equal(result.ok, true, result.error);
    assert.equal(result.status, "archived");
    await runtime.store.withArchivedSession("session-a", async (session) => {
      assert.equal(await readFile(path.join(session.artifactsRoot, "archive-evidence.txt"), "utf8"), "preserved");
    });
    assert.equal((await runtime.store.readConversationLog("session-a"))[0].user.text, "Preserve final history");
  });
});

test("archived access retains complete metadata and recovery while cleaning its temporary extraction", async () => {
  await withTemporaryRoot(async (root) => {
    const store = await storedFixture(root);
    const before = await store.readSession("session-a");
    const archiveBytes = await readFile(before.archivePath);
    let extractedRoot;
    const result = await store.withArchivedSession("session-a", async (session) => {
      assert.equal(session.status, "archived");
      assert.equal(session.metadata.private_storage_binding, "preserve-me");
      assert.equal(session.metadata.codex_conversation_id, "native-thread-a");
      extractedRoot = session.sessionRoot;
      assert.equal(await readFile(path.join(session.artifactsRoot, "recovery.txt"), "utf8"), "Keep this recovery");
      return "inspected";
    });
    assert.equal(result, "inspected");
    await assert.rejects(readdir(extractedRoot), { code: "ENOENT" });
    assert.deepEqual(await readFile(before.archivePath), archiveBytes);
    assert.equal((await store.readConversationLog("session-a"))[0].user.text, "Keep this history");
  });
});

test("attachment expiry atomically replaces a compressed archive while retaining text, descriptions and its archival date", async () => {
  await withTemporaryRoot(async (root) => {
    const store = await storedFixture(root, { publish: false });
    const id = "12345678-1234-4234-8234-123456789abc";
    await store.writeArtifact("session-a", `attachments/${id}/file`, "attachment payload");
    await store.writeArtifact("session-a", `attachments/${id}/attachment.json`, JSON.stringify({ attachmentId: id, fileName: "original.png" }));
    await store.writeStatus("session-a", "archived");
    await store.publishSessionArchive("session-a");
    const archived = await store.readSession("session-a");
    const before = await readFile(archived.archivePath);
    await assert.rejects(store.pruneArchivedSessionAttachments("session-a"), /callback/u);
    for (const beforePrune of [async () => ({ ok: false }), async () => { throw new Error("host failed"); }]) {
      await assert.rejects(store.pruneArchivedSessionAttachments("session-a", { beforePrune }));
      assert.deepEqual(await readFile(archived.archivePath), before);
    }
    const result = await store.pruneArchivedSessionAttachments("session-a", { beforePrune: async ({ session, attachmentIds, candidatePath }) => {
      assert.equal(session.archivedAt, archived.archivedAt);
      assert.deepEqual(attachmentIds, [id]);
      assert.ok((await readFile(candidatePath)).length);
      // Publication has not happened while the host records its receipt.
      assert.deepEqual(await readFile(archived.archivePath), before);
      return { ok: true };
    } });
    assert.deepEqual(result, { ok: true, attachmentIds: [id] });
    assert.equal((await store.readSession("session-a")).archivedAt, archived.archivedAt);
    assert.equal((await store.readConversationLog("session-a"))[0].user.text, "Keep this history");
    await store.withArchivedSession("session-a", async (session) => {
      await assert.rejects(readFile(path.join(session.artifactsRoot, "attachments", id, "file")), { code: "ENOENT" });
      assert.match(await readFile(path.join(session.artifactsRoot, "attachments", id, "attachment.json"), "utf8"), /original.png/u);
      assert.equal(await readFile(path.join(session.artifactsRoot, "recovery.txt"), "utf8"), "Keep this recovery");
    });
    assert.deepEqual(await store.pruneArchivedSessionAttachments("session-a", { beforePrune: () => { throw new Error("already expired"); } }),
      { ok: true, attachmentIds: [] });
  });
});

test("one extraction expires recovery and attachments, and each archive command is a labelled execution", async () => {
  await withTemporaryRoot(async (root) => {
    const store = await storedFixture(root, { publish: false });
    const id = "12345678-1234-4234-8234-123456789abc";
    await store.writeArtifact("session-a", `attachments/${id}/file`, "attachment payload");
    await store.writeStatus("session-a", "archived");
    await store.publishSessionArchive("session-a");
    const archivedAt = (await store.readSession("session-a")).archivedAt;
    const commands = [];
    const release = installVibe64ManagedExecutionProvider({
      async runCommand(request, context) {
        if (request.command === "tar") commands.push([request.args[0], request.execution.operationId, request.execution.label]);
        return context.runLocal();
      },
      async stopExecution() { return { ok: true, scopeEmpty: true }; }
    });
    let pruned;
    try {
      pruned = await store.withArchivedSession("session-a", async (_session, { pruneArtifacts, pruneAttachments }) => ({
        recovery: await pruneArtifacts(["recovery.txt"], { beforePrune: async ({ relativePaths }) => {
          assert.deepEqual(relativePaths, ["recovery.txt"]); return { ok: true };
        } }),
        attachments: await pruneAttachments({ beforePrune: async ({ attachmentIds }) => {
          assert.deepEqual(attachmentIds, [id]); return { ok: true };
        } })
      }));
    } finally { release(); }
    assert.deepEqual(pruned, { recovery: { ok: true, paths: ["recovery.txt"] }, attachments: { ok: true, attachmentIds: [id] } });
    const check = ["session-archive-check", "Checking a session archive"];
    const write = ["session-archive-write", "Writing a session archive"];
    assert.deepEqual(commands, [["-tzf", ...check], ["-xzf", "session-archive-read", "Opening an archived session"],
      ["-czf", ...write], ["-tzf", ...check], ["-czf", ...write], ["-tzf", ...check]]);
    assert.equal(await store.readArtifact("session-a", "recovery.txt"), "");
    assert.equal(await store.readArtifact("session-a", `attachments/${id}/file`), "");
    assert.equal((await store.readSession("session-a")).archivedAt, archivedAt);
    assert.equal((await store.readConversationLog("session-a"))[0].user.text, "Keep this history");
  });
});

test("locked archive publication preserves native text before deletion without changing metadata or message history", async () => {
  await withTemporaryRoot(async (root) => {
    const store = await storedFixture(root);
    const before = await store.readSession("session-a");
    const metadata = await readFile(before.archiveMetadataPath);
    const sourcePath = path.join(root, "preserved-chat.jsonl");
    await writeFile(sourcePath, "native-only chat text\n");
    let rows = [{ conversationId: "native" }];
    let savedCapability;
    await store.withArchivedSession("session-a", async (session, { publishArtifacts }) => {
      savedCapability = publishArtifacts;
      await retireNativeConversation({ binding: { conversationId: "native", workdir: root }, inspect: async () => rows,
        beforeDelete: async () => {
          assert.deepEqual(await publishArtifacts([{ relativePath: "native/native.chat.jsonl", sourcePath }]),
            { ok: true, paths: ["native/native.chat.jsonl"] });
          return { preserved: true, exclusive: true };
        }, remove: async () => {
          // A normal readable archive operation observes the published tar here;
          // publication did not recursively acquire the archive mutation lock.
          assert.equal(await store.readArtifact("session-a", "native/native.chat.jsonl"), "native-only chat text\n");
          rows = [];
        } });
      assert.equal(await readFile(path.join(session.artifactsRoot, "native/native.chat.jsonl"), "utf8"), "native-only chat text\n");
    });
    await assert.rejects(savedCapability([{ relativePath: "late.txt", sourcePath }]), /outside/);
    assert.deepEqual(await readFile(before.archiveMetadataPath), metadata);
    assert.equal((await store.readSession("session-a")).archivedAt, before.archivedAt);
    assert.equal((await store.readConversationLog("session-a"))[0].user.text, "Keep this history");
  });
});

test("archive publication rejects unsafe sources and destinations without publishing partial work", async () => {
  await withTemporaryRoot(async (root) => {
    const store = await storedFixture(root);
    const archived = await store.readSession("session-a");
    const original = await readFile(archived.archivePath);
    const sourcePath = path.join(root, "source.txt");
    await writeFile(sourcePath, "preserved");
    const link = path.join(root, "link.txt");
    await symlink(sourcePath, link);
    for (const file of [
      { relativePath: "../outside.txt", sourcePath },
      { relativePath: "native/link.txt", sourcePath: link },
      { relativePath: "native/directory.txt", sourcePath: root }
    ]) {
      await assert.rejects(store.withArchivedSession("session-a", async (_session, { publishArtifacts }) => {
        await publishArtifacts([{ relativePath: "native/first.txt", sourcePath }, file]);
      }));
      assert.deepEqual(await readFile(archived.archivePath), original);
    }
    await assert.rejects(store.withArchivedSession("session-a", async (session, { publishArtifacts }) => {
      await symlink(root, path.join(session.artifactsRoot, "linked"));
      await publishArtifacts([{ relativePath: "linked/outside.txt", sourcePath }]);
    }), /regular directories/);
    assert.deepEqual(await readFile(archived.archivePath), original);
    await assert.rejects(readFile(path.join(root, "outside.txt")), { code: "ENOENT" });
  });
});

test("exact archived artifact expiry keeps permanent text and leaves the original on failed confirmation", async () => {
  await withTemporaryRoot(async (root) => {
    const store = await storedFixture(root);
    const archived = await store.readSession("session-a");
    const original = await readFile(archived.archivePath);
    await assert.rejects(store.pruneArchivedSessionArtifacts("session-a", { relativePaths: ["recovery.txt"], beforePrune: async () => ({ ok: false }) }), /did not confirm/);
    assert.deepEqual(await readFile(archived.archivePath), original);
    assert.deepEqual(await store.pruneArchivedSessionArtifacts("session-a", { relativePaths: ["recovery.txt"], beforePrune: async ({ relativePaths }) => {
      assert.deepEqual(relativePaths, ["recovery.txt"]); return { ok: true };
    } }), { ok: true, paths: ["recovery.txt"] });
    assert.equal(await store.readArtifact("session-a", "recovery.txt"), "");
    assert.equal((await store.readConversationLog("session-a"))[0].user.text, "Keep this history");
    assert.equal((await store.readSession("session-a")).archivedAt, archived.archivedAt);
    assert.deepEqual(await store.pruneArchivedSessionArtifacts("session-a", { relativePaths: ["recovery.txt"], beforePrune: () => assert.fail("already absent") }),
      { ok: true, paths: [] });
  });
});

/** Runs `work` with every tar command recorded: its first argument, and the files an extraction made. */
async function withTarCommands(work) {
  const commands = [];
  const release = installVibe64ManagedExecutionProvider({
    async runCommand(request, context) {
      const result = await context.runLocal();
      if (request.command === "tar") {
        const extracted = request.args[0] === "-xzf"
          ? (await readdir(request.args[request.args.indexOf("-C") + 1], { recursive: true, withFileTypes: true }))
            .filter((entry) => entry.isFile()).length
          : null;
        commands.push(extracted === null ? [request.args[0]] : [request.args[0], extracted]);
      }
      return result;
    },
    async stopExecution() { return { ok: true, scopeEmpty: true }; }
  });
  try {
    await work();
  } finally {
    release();
  }
  return commands;
}

// 27 Dec 2026: a read of one metadata value, one chat page or one agent run of an archived session extracted the whole
// archive, its artifacts and attachments included. A read extracts the session's own records and the folders it reads.
test("a read of an archived session extracts only its records and the folders it reads, at 2 artifacts as at 200", async () => {
  await withTemporaryRoot(async (root) => {
    const extractions = [];
    for (const artifacts of [2, 200]) {
      const projectRoot = path.join(root, `project-${artifacts}`);
      await mkdir(projectRoot);
      const store = await storedFixture(projectRoot, { publish: false });
      for (let index = 0; index < artifacts; index += 1) {
        await store.writeArtifact("session-a", `outputs/${index}.txt`, "kept output");
      }
      await store.writeStatus("session-a", "archived");
      await store.publishSessionArchive("session-a");
      extractions.push([
        await withTarCommands(async () => assert.equal(await store.readMetadataValue("session-a", "private_storage_binding"), "preserve-me")),
        await withTarCommands(async () => assert.equal((await store.readConversationLog("session-a"))[0].user.text, "Keep this history")),
        await withTarCommands(async () => assert.equal((await store.readSession("session-a")).metadata.codex_conversation_id, "native-thread-a"))
      ]);
      // A read of an artifact extracts the artifacts it reads.
      assert.equal(await store.readArtifact("session-a", `outputs/${artifacts - 1}.txt`), "kept output");
    }
    assert.deepEqual(extractions[1], extractions[0]);
  });
});

test("expiry that the archive's listing shows has nothing to remove reads only the listing", async () => {
  await withTemporaryRoot(async (root) => {
    const store = await storedFixture(root, { publish: false });
    const id = "12345678-1234-4234-8234-123456789abc";
    // An attachment whose payload has already expired keeps its description.
    await store.writeArtifact("session-a", `attachments/${id}/attachment.json`, JSON.stringify({ attachmentId: id, fileName: "a.png" }));
    await store.writeStatus("session-a", "archived");
    await store.publishSessionArchive("session-a");
    const nothingToExpire = () => assert.fail("nothing to expire");
    const commands = await withTarCommands(async () => {
      assert.deepEqual(await store.pruneArchivedSessionAttachments("session-a", { beforePrune: nothingToExpire }),
        { ok: true, attachmentIds: [] });
      assert.deepEqual(await store.pruneArchivedSessionArtifacts("session-a", { relativePaths: ["gone.txt"], beforePrune: nothingToExpire }),
        { ok: true, paths: [] });
    });
    assert.deepEqual(commands, [["-tzf"], ["-tzf"]]);
    // One with something to remove is extracted and replaced, as before.
    assert.deepEqual(await store.pruneArchivedSessionArtifacts("session-a", { relativePaths: ["recovery.txt"], beforePrune: async () => ({ ok: true }) }),
      { ok: true, paths: ["recovery.txt"] });
  });
});

test("a failed archive operation releases its lock and temporary extraction for retry", async () => {
  await withTemporaryRoot(async (root) => {
    const store = await storedFixture(root);
    let extractedRoot;
    await assert.rejects(store.withArchivedSession("session-a", async (session) => {
      extractedRoot = session.sessionRoot;
      throw new Error("Provider refused cleanup");
    }), /Provider refused cleanup/u);
    await assert.rejects(readdir(extractedRoot), { code: "ENOENT" });
    assert.equal(await store.withArchivedSession("session-a", () => "retried"), "retried");
  });
});

test("open, incomplete and retained-closing sessions cannot enter archived work", async () => {
  await withTemporaryRoot(async (root) => {
    const store = await storedFixture(root, { publish: false });
    const forbidden = () => { throw new Error("Unsafe archive callback was invoked"); };
    await assert.rejects(store.withArchivedSession("session-a", forbidden), { code: "vibe64_session_archive_not_finalized" });
    await assert.rejects(store.withArchivedSession("missing", forbidden), { code: "vibe64_session_archive_incomplete" });
    await store.writeStatus("session-a", "archived");
    await store.publishSessionArchive("session-a");
    const closing = path.join(store.paths().closingSessionsRoot, "session-a");
    await mkdir(closing, { recursive: true });
    await assert.rejects(store.withArchivedSession("session-a", forbidden), { code: "vibe64_session_archive_not_finalized" });
    await rm(closing, { recursive: true });
    const archived = await store.readSession("session-a");
    await writeFile(archived.archivePath, "corrupt gzip data");
    await assert.rejects(store.withArchivedSession("session-a", forbidden), { code: "vibe64_session_archive_invalid" });
  });
});

test("archived operations serialize across store instances", async () => {
  await withTemporaryRoot(async (root) => {
    const first = await storedFixture(root);
    await first.createSession({ sessionId: "session-b", runtimeKind: "genesis" });
    await first.writeStatus("session-b", "archived");
    await first.publishSessionArchive("session-b");
    const second = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "state") });
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    const calls = [];
    const active = first.withArchivedSession("session-a", async () => {
      calls.push("first");
      entered.resolve();
      await release.promise;
      calls.push("first-finished");
    });
    await entered.promise;
    let queued;
    try {
      queued = second.withArchivedSession("session-a", async () => { calls.push("second"); }, {
        beforeWork: async () => { calls.push("second-checked"); }
      });
      // The same archive work on another session, started after the second call and with one more
      // archive command to run, is done while the second call still waits for the first's lock.
      assert.equal(await second.withArchivedSession("session-b", () => "opened"), "opened");
      assert.deepEqual(calls, ["first"]);
    } finally {
      release.resolve();
    }
    await Promise.all([active, queued]);
    assert.deepEqual(calls, ["first", "first-finished", "second-checked", "second"]);
  });
});

test("archive metadata cannot redirect an operation to another session", async () => {
  await withTemporaryRoot(async (root) => {
    const store = await storedFixture(root);
    const session = await store.readSession("session-a");
    const metadata = JSON.parse(await readFile(session.archiveMetadataPath, "utf8"));
    metadata.sessionId = "session-b";
    metadata.index.sessionId = "session-b";
    await writeFile(session.archiveMetadataPath, JSON.stringify(metadata));
    await assert.rejects(store.withArchivedSession("session-a", () => {
      throw new Error("Mismatched archive was accepted");
    }), { code: "vibe64_invalid_session_archive_metadata" });
  });
});
