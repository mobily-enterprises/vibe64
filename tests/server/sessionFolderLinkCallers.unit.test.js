import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { createSessionConversationStore } from "../../packages/vibe64-runtime/src/server/sessionConversationStore.js";

// The editor's other readers and writers of a session's own folder (temporary chats, chat turns, an agent run's
// history, renewal and a new session's stage) go through the one owner of that folder's files
// (sessionStoreLayout.js, SESSION_FOLDER_FILES), as sessionFolderLinks.unit.test.js holds for the chat's current file,
// status and metadata: a link the session leaves where they go is refused, and nothing it leads to is read, written,
// truncated or removed. A status the session wrote is never shown in a refusal.

const at = (serial, second = 0) => new Date(Date.UTC(2026, 11, 1) + serial * 60_000 + second * 1000).toISOString();
const SECRET = "editor-private-token-7c2a";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-session-folder-link-callers-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const store = createVibe64SessionStore({
    projectContextRoot: root,
    projectRuntimeRoot: path.join(root, "state/projects/example")
  });
  await store.createSession({ sessionId: "one", runtimeKind: "genesis" });
  const sessionRoot = store.paths("one").sessionRoot;
  const outside = path.join(root, "editor-private");
  await mkdir(outside, { recursive: true });
  const secretFile = path.join(outside, "auth.json");
  await writeFile(secretFile, `{"token":"${SECRET}"}\n`);
  return { root, store, sessionRoot, outside, secretFile };
}

async function addTurns(store, scope, count, prefix) {
  await store.conversationStorage.write(scope, async (tx) => {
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

test("a temporary chat under a conversations folder the session swapped for a link is refused on read, write and removal", async (t) => {
  const f = await fixture(t);
  const scope = { sessionId: "one", conversationId: "side" };
  await addTurns(f.store, scope, 2, "first");
  // The session moves its chats where the editor can reach and it cannot, and leaves a link in their place.
  const moved = path.join(f.outside, "conversations");
  await rename(path.join(f.sessionRoot, "conversations"), moved);
  await symlink(moved, path.join(f.sessionRoot, "conversations"));
  const transcript = path.join(moved, "side/conversation-log/transcript.jsonl");
  const before = await readFile(transcript, "utf8");

  await assert.rejects(f.store.conversationStorage.read(scope, (tx) => tx.listTurnIds()), refusedAsLink);
  await assert.rejects(addTurns(f.store, scope, 1, "more"), refusedAsLink);
  assert.equal(await readFile(transcript, "utf8"), before, "nothing is written where the link leads");
  await assert.rejects(f.store.deleteSessionConversation("one", "side"), refusedAsLink);
  assert.deepEqual(await readdir(moved), ["side"], "nothing is removed where the link leads");
});

test("a chat turn's folder the session swapped for a link is refused, and the turn files it leads to are never read", async (t) => {
  const f = await fixture(t);
  const sessionPaths = f.store.paths("one");
  const planted = path.join(f.outside, "turn");
  await mkdir(planted);
  await writeFile(path.join(planted, "user.20261201T000000000Z.md"), SECRET);
  await mkdir(sessionPaths.conversationLogRoot, { recursive: true });
  await symlink(planted, path.join(sessionPaths.conversationLogRoot, "000001"));
  const conversations = createSessionConversationStore({
    state: { now: () => new Date() }, storePaths: {}, recordFiles: {}, archiveAccess: {}, sessionRecords: {}
  });
  await assert.rejects(conversations.readConversationTurnDirectory(sessionPaths, "000001"), refusedAsLink);
});

test("an agent run's history the session swapped for a link is refused when turns move to it, and its target is unchanged", async (t) => {
  const f = await fixture(t);
  const write = (patch) => f.store.writeAgentRunEvent("one", "run-1", { event: { kind: patch.state }, patch });
  await symlink(f.secretFile, path.join(f.sessionRoot, "agent-runs/run-1.history.jsonl"));
  const before = await readFile(f.secretFile, "utf8");
  // Two turns stay in the run; the third's start moves the first to the history, where the link stands.
  for (const state of ["active", "completed", "active", "completed"]) await write({ state });
  await assert.rejects(write({ state: "active" }), refusedAsLink);
  assert.equal(await readFile(f.secretFile, "utf8"), before, "the link's target is neither truncated nor appended to");
});

test("a renewal step refuses a status the session wrote by the status it needs, never by the status's text", async (t) => {
  const f = await fixture(t);
  const renewalId = "renewal-1";
  await f.store.createSession({ sessionId: "two", metadata: { renewal_id: renewalId, renewed_from: "one" } });
  await writeFile(path.join(f.store.paths("two").sessionRoot, "status"), `${SECRET}\n`);
  await assert.rejects(
    f.store.rollbackRenewalSuccessorActivation({ renewalId, sourceSessionId: "one", successorSessionId: "two" }),
    (error) => {
      assert.equal(error?.code, "vibe64_session_renewal_rollback_status_invalid");
      assert.doesNotMatch(`${error.message} ${JSON.stringify(error.params ?? {})}`, new RegExp(SECRET));
      return true;
    }
  );
});

test("a new session's stage whose metadata folder is a link is refused, and nothing is written where it leads", async (t) => {
  const f = await fixture(t);
  // The stage's name has a random part; fixing it here stands for a swap that won the race against the editor.
  const crypto = createRequire(import.meta.url)("node:crypto");
  const randomUUID = crypto.randomUUID;
  const STAGE = "00000000-0000-4000-8000-00000000c0de";
  // Only the stage's own name, which sessionCreation.js asks for itself; every other caller keeps its random ids.
  crypto.randomUUID = (...args) => (
    String(new Error().stack).split("\n")[2]?.includes("vibe64-runtime/src/server/sessionCreation.js") ? STAGE : randomUUID(...args)
  );
  syncBuiltinESMExports();
  t.after(() => {
    crypto.randomUUID = randomUUID;
    syncBuiltinESMExports();
  });
  const stage = path.join(f.store.paths().activeSessionsRoot, ".creating", `three.${process.pid}.${STAGE}`);
  await mkdir(stage, { recursive: true });
  await symlink(f.outside, path.join(stage, "metadata"));
  await assert.rejects(f.store.createSession({ sessionId: "three", metadata: { label: "Named" } }), refusedAsLink);
  assert.deepEqual(await readdir(f.outside), ["auth.json"], "no metadata value is written where the link leads");
});
