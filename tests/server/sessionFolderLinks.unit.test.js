import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";

// A session's own folder (`sessions/active/<id>/`: its status, metadata, agent runs, chats) is the session's to write,
// its AI's and commands' included, while the editor that reads and writes it can reach what the session cannot. These
// tests leave links where the editor's files go, as a session's AI could, and hold that the editor refuses each one and
// never reads, truncates, appends to or writes what it leads to, and never puts a file's text in its refusal.

const at = (serial, second = 0) => new Date(Date.UTC(2026, 11, 1) + serial * 60_000 + second * 1000).toISOString();
const SECRET = "editor-private-token-0d1f";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-session-folder-links-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createVibe64SessionStore({
    projectContextRoot: root,
    projectRuntimeRoot: path.join(root, "state/projects/example")
  });
  await store.createSession({ sessionId: "one", runtimeKind: "genesis" });
  const sessionRoot = store.paths("one").sessionRoot;
  // What the editor can reach and the session cannot: a file and a folder outside the session's folder.
  const outside = path.join(root, "editor-private");
  await mkdir(outside, { recursive: true });
  const secretFile = path.join(outside, "auth.json");
  await writeFile(secretFile, `{"token":"${SECRET}"}\nunfinished`);
  return { root, store, sessionRoot, outside, secretFile };
}

async function addTurns(store, count, prefix) {
  await store.conversationStorage.write("one", async (tx) => {
    for (let index = 0; index < count; index += 1) {
      const id = await tx.nextTurnId();
      await tx.appendMessage(id, { role: "user", text: `${prefix} question ${id}`, at: at(Number(id)), messageId: `${prefix}-user-${id}` });
      await tx.appendMessage(id, { role: "assistant", text: `${prefix} answer ${id}`, at: at(Number(id), 3), messageId: `${prefix}-reply-${id}` });
    }
  });
}

const refusedAsLink = (error) => {
  assert.equal(error?.code, "vibe64_path_link", `expected a link refusal, got ${error?.code}: ${error?.message}`);
  assert.doesNotMatch(String(error.message), new RegExp(SECRET), "a refusal never carries the file's text");
  return true;
};

test("a chat's history shard the session swapped for a link is refused when turns move to history, and its target is neither truncated nor appended to", async (t) => {
  const f = await fixture(t);
  await addTurns(f.store, 10, "first");
  const history = path.join(f.sessionRoot, "conversation-log/history");
  await mkdir(history);
  await symlink(f.secretFile, path.join(history, "ids-0-0.jsonl"));
  const before = await readFile(f.secretFile, "utf8");
  // Past 64 turns the oldest 48 move to history, whose id shard the link stands in for.
  await assert.rejects(addTurns(f.store, 60, "more"), refusedAsLink);
  assert.equal(await readFile(f.secretFile, "utf8"), before, "the link's target is unchanged");
});

test("a chat's history folder the session swapped for a link is refused, and nothing is written into or removed from where it leads", async (t) => {
  const f = await fixture(t);
  await addTurns(f.store, 10, "first");
  // A file of the history's own naming where the link leads: a writer that followed the link would remove it.
  await writeFile(path.join(f.outside, "index-9.json"), "kept\n");
  await symlink(f.outside, path.join(f.sessionRoot, "conversation-log/history"));
  await assert.rejects(addTurns(f.store, 60, "more"), refusedAsLink);
  assert.deepEqual((await readdir(f.outside)).sort(), ["auth.json", "index-9.json"]);
});

test("a chat's current file the session swapped for a link is refused on read and write, and its target is unchanged", async (t) => {
  const f = await fixture(t);
  await addTurns(f.store, 2, "first");
  const transcript = path.join(f.sessionRoot, "conversation-log/transcript.jsonl");
  await rm(transcript);
  await symlink(f.secretFile, transcript);
  const before = await readFile(f.secretFile, "utf8");
  await assert.rejects(f.store.conversationStorage.read("one", (tx) => tx.readRevision()), refusedAsLink);
  await assert.rejects(addTurns(f.store, 1, "more"), refusedAsLink);
  assert.equal(await readFile(f.secretFile, "utf8"), before);
});

test("a session status the session swapped for a link to a private file is refused, never shown in an error", async (t) => {
  const f = await fixture(t);
  const status = path.join(f.sessionRoot, "status");
  await rm(status, { force: true });
  await symlink(f.secretFile, status);
  await assert.rejects(f.store.readSession("one"), refusedAsLink);
  await assert.rejects(f.store.readStatus("one"), refusedAsLink);
});

test("a status the session wrote that is no status is refused without its text", async (t) => {
  const f = await fixture(t);
  await writeFile(path.join(f.sessionRoot, "status"), `${SECRET}\n`);
  await assert.rejects(f.store.readSession("one"), (error) => {
    assert.equal(error?.code, "vibe64_invalid_session_status");
    assert.doesNotMatch(String(error.message), new RegExp(SECRET));
    return true;
  });
});

test("a metadata value or folder the session swapped for a link is refused on read and write, and nothing is written where it leads", async (t) => {
  const f = await fixture(t);
  const metadata = path.join(f.sessionRoot, "metadata");
  await mkdir(metadata, { recursive: true });
  await symlink(f.secretFile, path.join(metadata, "label"));
  await assert.rejects(f.store.readMetadataValue("one", "label"), refusedAsLink);
  assert.equal((await f.store.readMetadata("one")).label, undefined, "a listing of the folder skips the link");
  await assert.rejects(f.store.writeSessionLabel("one", "Named", { onlyIfUnnamed: true }), refusedAsLink);

  await rm(metadata, { recursive: true, force: true });
  await symlink(f.outside, metadata);
  await assert.rejects(f.store.readMetadata("one"), refusedAsLink);
  await assert.rejects(f.store.writeMetadataValue("one", "note", "planted"), refusedAsLink);
  await assert.rejects(f.store.deleteMetadataValue("one", "auth.json"), refusedAsLink);
  assert.deepEqual(await readdir(f.outside), ["auth.json"], "nothing is written into or removed from the link's target");
});

test("an agent runs or background tasks folder the session swapped for a link is refused, and no record is written where it leads", async (t) => {
  const f = await fixture(t);
  for (const folder of ["agent-runs", "background-tasks"]) {
    await rm(path.join(f.sessionRoot, folder), { recursive: true, force: true });
    await symlink(f.outside, path.join(f.sessionRoot, folder));
  }
  await assert.rejects(f.store.writeAgentRunEvent("one", "run-1", { event: { kind: "started" }, patch: { state: "running" } }),
    refusedAsLink);
  await assert.rejects(f.store.writeBackgroundTaskEvent("one", "task-1", { event: { kind: "started" } }), refusedAsLink);
  assert.deepEqual(await readdir(f.outside), ["auth.json"]);
});

test("Save and Update running in one project's session are not another project's session with the same id", async () => {
  const { createSessionWorkOperations } = await import("../../packages/vibe64-sessions/src/server/sessionWorkOperations.js");
  const operations = createSessionWorkOperations();
  await runWithProjectRequestContext({ slug: "shop" }, async () => operations.start("save", "2026-12-08_15-19-11", "op-shop"));
  await runWithProjectRequestContext({ slug: "garden" }, async () => {
    assert.equal(operations.operationId("save", "2026-12-08_15-19-11"), undefined);
    assert.equal(operations.isRunning("2026-12-08_15-19-11"), false);
  });
  await runWithProjectRequestContext({ slug: "shop" }, async () => {
    assert.equal(operations.operationId("save", "2026-12-08_15-19-11"), "op-shop");
    operations.finish("save", "2026-12-08_15-19-11", "op-shop");
    assert.equal(operations.isRunning("2026-12-08_15-19-11"), false);
  });
});

test("a held message in one project's session never joins or answers for another project's with the same ids", async () => {
  const { createHeldMessages } = await import("../../packages/vibe64-sessions/src/server/heldMessages.js");
  const written = [];
  const records = {
    async hold(sessionId, messageId) { written.push(["hold", sessionId, messageId]); },
    async settle(sessionId, messageId, receipt) { written.push(["settle", sessionId, messageId, receipt.status]); },
    async read() { return null; }
  };
  const held = createHeldMessages({ records, answerMs: 20, outcomeMs: 60 });
  const release = Promise.withResolvers();
  const starts = [];
  const slow = (project) => async ({ stage }) => {
    starts.push(project);
    stage("workspace-preparation");
    await release.promise;
    return { ok: true, delivered: true };
  };
  try {
    const sessionId = "2026-12-08_15-19-11";
    assert.equal((await runWithProjectRequestContext({ slug: "shop" }, () => held.send(sessionId, "m1", slow("shop")))).status, "queued");
    assert.equal((await runWithProjectRequestContext({ slug: "garden" }, () => held.send(sessionId, "m1", slow("garden")))).status, "queued");
    assert.deepEqual(starts, ["shop", "garden"], "each project's send delivers its own message");
    assert.equal(await runWithProjectRequestContext({ slug: "lab" }, async () => held.inspect(sessionId, "m1")), null,
      "a third project with the same ids reads no delivery check");
    assert.ok(written.every(([, recordedSessionId, messageId]) => recordedSessionId === sessionId && messageId === "m1"));
  } finally {
    release.resolve();
    await held.close();
  }
});
