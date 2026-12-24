import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { recordCodexContextUsageSignal } from "@local/vibe64-terminals/server/context-usage";
import { createClaudeConversationStorage } from "../../packages/vibe64-terminals/src/server/claudeConversationStorage.js";
import {
  recordOpenCodeSessionIdentity,
  writeOpenCodeSessionMetadata
} from "../../packages/vibe64-terminals/src/server/openCodeConversationStorage.js";

// Each session write took the session's lock, raised its revision and rewrote its manifest (session.json, two disk
// syncs) even when it changed nothing. OpenCode's turn monitor writes each completed answer of a long turn again on
// every quarter-second poll, so a turn of six answers raised the revision 24 times a second, and every raise made the
// session look changed to the pages comparing revisions. A write that changes nothing now leaves both as they were.

async function sessionStore(t) {
  const systemRoot = await mkdtemp(path.join(os.tmpdir(), "vibe64-unchanged-writes-"));
  t.after(() => rm(systemRoot, { recursive: true, force: true }));
  const store = createVibe64SessionStore({ projectContextRoot: systemRoot, projectRuntimeRoot: path.join(systemRoot, "projects/one") });
  await store.createSession({ sessionId: "work", runtimeKind: "genesis" });
  return store;
}

/** The session's revision and its manifest file's identity: what a write that changed nothing leaves as it was. */
async function savedRevision(store) {
  const manifest = await stat(store.paths("work").manifestPath, { bigint: true });
  return { revision: (await store.readManifest("work")).revision, manifest: `${manifest.ino}:${manifest.size}:${manifest.mtimeNs}` };
}

test("a conversation write of a message already saved keeps the session's revision and manifest", async (t) => {
  const store = await sessionStore(t);
  await store.writeConversationUserMessage("work", { text: "Add search.", messageId: "request-1" });
  const answer = { text: "Search is in.", messageId: "answer-1" };
  assert.equal((await store.writeConversationAssistantMessage("work", answer)).assistant.text, "Search is in.");
  const saved = await savedRevision(store);
  // A turn monitor's polls: the answer it saved is written again each time.
  for (let poll = 0; poll < 4; poll += 1) assert.equal(await store.writeConversationAssistantMessage("work", answer), null);
  assert.deepEqual(await savedRevision(store), saved);
  const [turn] = await store.readConversationLog("work");
  assert.deepEqual(turn.messages.map((message) => message.text), ["Add search.", "Search is in."]);
  await store.writeConversationCommentaryMessage("work", { text: "Checking.", messageId: "progress-1" });
  assert.equal((await savedRevision(store)).revision, saved.revision + 1, "a message that is new raises it once");
});

test("metadata writes that leave the saved values as they were keep the session's revision and files", async (t) => {
  const store = await sessionStore(t);
  await store.writeMetadataValue("work", "canonical_commit", "0123abc");
  await store.writeSessionLabel("work", "Search");
  const valuePath = path.join(store.paths("work").metadataRoot, "canonical_commit");
  const value = await stat(valuePath, { bigint: true });
  const saved = await savedRevision(store);
  // A repository check finding the same commit, a value cleared twice, a name given only to an unnamed session.
  await store.writeMetadataValue("work", "canonical_commit", "0123abc");
  await store.writeMetadataValueForRenewal("work", "canonical_commit", "0123abc");
  await store.deleteMetadataValue("work", "never_saved");
  await store.deleteMetadataValues("work", ["never_saved", "also_never_saved"]);
  assert.equal(await store.writeSessionLabel("work", "Another name", { onlyIfUnnamed: true }), "Search");
  await store.writeSessionLabel("work", "Search");
  assert.deepEqual(await savedRevision(store), saved);
  const after = await stat(valuePath, { bigint: true });
  assert.deepEqual([after.ino, after.mtimeNs], [value.ino, value.mtimeNs], "the value's file is not rewritten");
  await store.writeMetadataValue("work", "canonical_commit", "4567def");
  assert.equal((await savedRevision(store)).revision, saved.revision + 1, "a changed value raises it once");
  assert.equal(await store.readMetadataValue("work", "canonical_commit"), "4567def");
});

test("a background task event its caller declines keeps the session's revision and manifest", async (t) => {
  const store = await sessionStore(t);
  await store.writeBackgroundTaskEvent("work", "turn-checkpoint", { event: { kind: "checkpoint-created" }, patch: { status: "ready" } });
  const saved = await savedRevision(store);
  const task = await store.writeBackgroundTaskEvent("work", "turn-checkpoint", {
    event: { kind: "checkpoint-confirmed" },
    patch: { status: "ready" },
    shouldWrite: () => false
  });
  assert.equal(task.status, "ready");
  assert.deepEqual(await savedRevision(store), saved);
});

test("a nested write that changes nothing leaves the enclosing mutation's revision raise to the writes that did", async (t) => {
  const store = await sessionStore(t);
  await store.writeMetadataValue("work", "agent_context_usage_provider", "codex");
  const saved = await savedRevision(store);
  // One context-usage record: some of its values are new, others are the ones already saved.
  await store.mutateSession("work", () => Promise.all([
    store.writeMetadataValue("work", "agent_context_usage_provider", "codex"),
    store.writeMetadataValue("work", "agent_context_used_tokens", "1200")
  ]));
  assert.equal((await savedRevision(store)).revision, saved.revision + 1);
  assert.equal(await store.readMetadataValue("work", "agent_context_used_tokens"), "1200");
});

test("each engine's record of values it has already saved keeps the session's revision and manifest", async (t) => {
  const store = await sessionStore(t);
  const context = { runtime: { store }, session: { metadata: {} }, sessionId: "work" };
  const claudeStorage = createClaudeConversationStorage({ createError: (message) => new Error(message) });
  await store.writeMetadataValue("work", "agent_identity_conversation_id", "thread-1");
  // Codex reports its context usage after each model response, and again, unchanged, when it replays the thread.
  const usage = {
    method: "thread/tokenUsage/updated",
    params: {
      threadId: "thread-1",
      tokenUsage: { last: { inputTokens: 80, totalTokens: 90 }, modelContextWindow: 100, total: { totalTokens: 120 } },
      turnId: "turn-2"
    }
  };
  assert.equal((await recordCodexContextUsageSignal(store, "work", usage, { expectedThreadId: "thread-1" })).usedTokens, 90);
  await claudeStorage.metadata(context, { claude_conversation_id: "claude-1" });
  await writeOpenCodeSessionMetadata(context, { opencode_conversation_id: "opencode-1" });
  const saved = await savedRevision(store);
  assert.equal(await recordCodexContextUsageSignal(store, "work", usage, { expectedThreadId: "thread-1" }), null);
  await claudeStorage.metadata(context, { claude_conversation_id: "claude-1" });
  await writeOpenCodeSessionMetadata(context, { opencode_conversation_id: "opencode-1" });
  assert.deepEqual(await savedRevision(store), saved);
  await writeOpenCodeSessionMetadata(context, { opencode_conversation_id: "opencode-2" });
  assert.equal((await savedRevision(store)).revision, saved.revision + 1, "a new value raises it once");
});

// 23 Dec 2026: recording an OpenCode conversation's identity kept only its id in the context's metadata, so each later
// record on the same context, made at every OpenCode start, wrote all its values again with a new capture time.
test("an OpenCode identity recorded once is current for the rest of its context's use", async (t) => {
  const store = await sessionStore(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T00:00:00.000Z") });
  const context = { runtime: { store }, session: { metadata: {} }, sessionId: "work", workdir: "/work/source" };
  await recordOpenCodeSessionIdentity(context, "opencode-1");
  const saved = await savedRevision(store);
  t.mock.timers.tick(60_000);
  await recordOpenCodeSessionIdentity(context, "opencode-1");
  assert.deepEqual(await savedRevision(store), saved);
  assert.equal(await store.readMetadataValue("work", "agent_identity_captured_at"), "2026-12-23T00:00:00.000Z");
  await recordOpenCodeSessionIdentity(context, "opencode-2");
  assert.equal((await savedRevision(store)).revision, saved.revision + 1, "a new conversation is recorded once");
  assert.equal(await store.readMetadataValue("work", "agent_identity_conversation_id"), "opencode-2");
});
