import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, access } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  __testables,
  cleanupSessionSaveCommitMessage,
  generateSessionSaveCommitMessage,
  OWN_REPOSITORY_TREE,
  recordSessionSaveMessage,
  SESSION_SAVE_MESSAGE_METADATA,
  SESSION_SAVE_MESSAGE_REFUSED_METADATA,
  sessionSaveMessage,
  sessionSaveStory
} from "../../packages/vibe64-terminals/src/server/sessionSaveCommitMessage.js";

const { normalizeSessionSaveCommitMessage, sessionSaveCommitMessagePrompt } = __testables;

const catalogRevision = `sha256:${"a".repeat(64)}`;

function resolvedHelperProfile(workloadId = "commit_title") {
  return {
    limits: {
      maxInputCharacters: 20_000,
      maxOutputCharacters: 200,
      timeoutMs: 30_000
    },
    model: "gpt-5.6-luna",
    policy: {
      environmentAccess: false,
      networkAccess: false,
      repositoryWrite: false,
      tools: "none"
    },
    profileId: "helper",
    providerId: "codex",
    request: {
      allowProviderModelFallback: false,
      reasoning: true,
      summary: false
    },
    revision: "codex-helper-v1",
    thinking: "low",
    workloadId
  };
}

test("commit-message prompt is bounded, specific, and contains only change facts", () => {
  const prompt = sessionSaveCommitMessagePrompt({
    files: Array.from({ length: 45 }, (_, index) => ({
      added: index + 1,
      deleted: index,
      path: `packages/feature-${index}/src/service.js`,
      status: "M"
    })),
    totalCount: 45
  });
  assert.match(prompt, /Changed files: 45/u);
  assert.match(prompt, /M: packages\/feature-0\/src\/service\.js \(\+1 -0\)/u);
  assert.match(prompt, /…and 5 more changed files/u);
  assert.doesNotMatch(prompt, /feature-44/u);
  assert.match(prompt, /do not use tools/iu);
});

async function namingFixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-routed-naming-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const selection = { engineId: "opencode", modelProviderId: "deepseek", modelId: "deepseek-flash", agentId: "build", variantId: "", catalogRevision };
  const calls = [];
  const task = { status: "running", operationId: "save-1" };
  const actor = { role: "member", username: "ada" };
  const context = { vibe64User: actor, session: { sessionId: "session-1", metadata: {
    assistant_selection: JSON.stringify({ ...selection, engineId: "codex", agentId: "codex", modelProviderId: "openai", modelId: "gpt-6-astra" })
  } }, runtime: { stateRoot: root, store: {
    async readBackgroundTask(sessionId, taskId) { assert.equal(sessionId, "session-1"); assert.equal(taskId, "save-work"); return structuredClone(task); },
    async writeBackgroundTaskEvent(_sessionId, _taskId, { patch }) { Object.assign(task, structuredClone(patch)); }
  } } };
  const profile = { ...resolvedHelperProfile(), model: selection.modelId, providerId: selection.engineId };
  const agent = {
    async resolveAssistantPurpose(input, options) {
      calls.push("resolve");
      assert.deepEqual(input, { purpose: "commit_title" });
      assert.equal(options.vibe64User, actor);
      return { available: true, effectiveSelection: selection, connectionIdentity: "shared-key-generation-1" };
    },
    async resolveEphemeralExecutionProfile(scope, input, options) {
      calls.push("profile");
      assert.deepEqual(input, { profileId: "helper", workloadId: "commit_title" });
      assert.deepEqual(options.assistantSelection, selection);
      assert.equal(options.expectedConnectionIdentity, "shared-key-generation-1");
      assert.equal(task.assistantHelper.scope.id, scope.id, "ownership precedes provider setup");
      return profile;
    },
    async runEphemeralChatTurn(scope, input, options) {
      calls.push("run");
      assert.equal(input.executionProfile, profile);
      assert.match(input.prompt, /Changed files/u);
      assert.deepEqual(input.outputSchema.required, ["subject"]);
      assert.equal(options.session, undefined);
      await options.onEvent({ type: "helper-execution", executionId: "managed-helper-1" });
      await options.onEvent({ type: "thread", threadId: "native-helper-1" });
      await options.onEvent({ type: "turn", turnId: "native-turn-1" });
      assert.equal(task.assistantHelper.conversationId, "native-helper-1");
      assert.equal(task.assistantHelper.runId, "native-turn-1");
      return { ok: true, text: '{"subject":"Improve booking availability rules"}', executionProfile: profile };
    },
    async deleteEphemeralConversation(scope, input, options) {
      calls.push("delete");
      assert.deepEqual(scope, task.assistantHelper.scope);
      assert.deepEqual(options.assistantSelection, task.assistantHelper.selection);
      assert.equal(input.cleanupExecutionId, task.assistantHelper.executionId);
      return { ok: true };
    }
  };
  return { agent, calls, context, profile, task, run: () => generateSessionSaveCommitMessage({ agent, agentContext: context, changes: {} }) };
}

test("Save naming resolves shared Helper for a member with personal main chat and cleans its own scope", async (t) => {
  const f = await namingFixture(t);
  const result = await f.run();
  assert.equal(result.subject, "Improve booking availability rules");
  assert.deepEqual(result.executionProfile, f.profile);
  assert.deepEqual(f.calls, ["resolve", "profile", "run", "delete"]);
  assert.equal(f.task.assistantHelper, null);
  assert.equal(f.task.operationId, "save-1");
  assert.equal(JSON.parse(f.context.session.metadata.assistant_selection).modelId, "gpt-6-astra");
});

test("Save naming refuses unavailable Helper without starting a provider", async (t) => {
  const f = await namingFixture(t);
  f.agent.resolveAssistantPurpose = async () => ({ available: false, reasonCode: "helper_review_required", message: "Review Helper first." });
  await assert.rejects(f.run(), { code: "helper_review_required" });
  assert.deepEqual(f.calls, []);
  assert.equal(f.task.assistantHelper, undefined);
});

test("Save retains failed cleanup and retries it before resolving or starting another naming helper", async (t) => {
  const f = await namingFixture(t);
  const cleanup = f.agent.deleteEphemeralConversation;
  f.agent.deleteEphemeralConversation = async () => ({ ok: false, code: "cleanup_failed", error: "Retry cleanup." });
  await assert.rejects(f.run(), { code: "cleanup_failed" });
  const helper = structuredClone(f.task.assistantHelper);
  assert.equal(helper.conversationId, "native-helper-1");
  assert.equal(helper.executionId, "managed-helper-1");
  await access(helper.scope.runtimeRoot);
  f.calls.length = 0;
  await assert.rejects(f.run(), { code: "cleanup_failed" });
  assert.deepEqual(f.calls, [], "failed existing cleanup blocks new inference");
  f.agent.deleteEphemeralConversation = cleanup;
  await cleanupSessionSaveCommitMessage({ agent: f.agent, agentContext: f.context });
  assert.deepEqual(f.calls, ["delete"], "session close can recover ownership without resolving another model");
  assert.equal(f.task.assistantHelper, null);
  await assert.rejects(access(helper.scope.runtimeRoot), { code: "ENOENT" });
  await f.run();
});

test("Save naming cleans an empty failed scope and retains cleanup failure ahead of the inference error", async (t) => {
  const f = await namingFixture(t);
  f.agent.resolveEphemeralExecutionProfile = async () => { throw Object.assign(new Error("Connection changed."), { code: "connection_changed" }); };
  const cleanup = f.agent.deleteEphemeralConversation;
  await assert.rejects(f.run(), { code: "connection_changed" });
  assert.equal(f.task.assistantHelper, null);
  f.agent.deleteEphemeralConversation = async () => ({ ok: false, code: "cleanup_failed" });
  await assert.rejects(f.run(), (error) => error.code === "cleanup_failed" && error.cause?.code === "connection_changed");
  assert.equal(f.task.assistantHelper.conversationId, "");
  f.agent.deleteEphemeralConversation = cleanup;
  await assert.rejects(f.run(), { code: "connection_changed" });
  assert.equal(f.task.assistantHelper, null);
});

test("invalid or unverified naming responses are rejected after confirmed cleanup", async (t) => {
  const f = await namingFixture(t);
  assert.throws(() => normalizeSessionSaveCommitMessage("Save Vibe64 work"), { code: "vibe64_session_save_message_generic" });
  assert.throws(() => normalizeSessionSaveCommitMessage("A title\nwith a body"), { code: "vibe64_session_save_message_subject_invalid" });
  for (const [result, code] of [
    [{ ok: false, code: "provider_failed", error: "Provider failed." }, "provider_failed"],
    [{ ok: true, text: '{"subject":"Improve search"}' }, "vibe64_session_save_message_execution_profile_missing"],
    [{ ok: true, executionProfile: f.profile, text: '{"extra":true,"subject":"Improve search"}' }, "vibe64_session_save_message_invalid"]
  ]) {
    f.agent.runEphemeralChatTurn = async (_scope, _input, options) => { await options.onEvent({ type: "thread", threadId: "rejected" }); return result; };
    await assert.rejects(f.run(), { code });
    assert.equal(f.task.assistantHelper, null);
  }
});

test("Save keeps cleanup paths usable when clearing durable helper ownership fails", async (t) => {
  const f = await namingFixture(t);
  const store = f.context.runtime.store;
  const write = store.writeBackgroundTaskEvent;
  store.writeBackgroundTaskEvent = async (sessionId, taskId, event) => {
    if (event.patch.assistantHelper === null) throw new Error("Task write failed.");
    return write(sessionId, taskId, event);
  };
  await assert.rejects(f.run(), /Task write failed/u);
  const scope = f.task.assistantHelper.scope;
  await access(scope.workdir);
  await access(scope.runtimeRoot);
  store.writeBackgroundTaskEvent = write;
  await cleanupSessionSaveCommitMessage({ agent: f.agent, agentContext: f.context });
  assert.equal(f.task.assistantHelper, null);
  await assert.rejects(access(scope.runtimeRoot), { code: "ENOENT" });
});

test("the session's AI's commit message is a subject, then a blank line and a body long enough for its story", () => {
  const body = `Symptom: "${"x".repeat(2000)}".\nCause: ${"c".repeat(1500)}.\nClass: ${"k".repeat(1500)}.`;
  assert.equal(sessionSaveStory(`  Fix the helper's PATH\r\n\r\n${body}\n\n`), `Fix the helper's PATH\n\n${body}`);
  assert.equal(sessionSaveStory("Fix the helper's PATH"), "Fix the helper's PATH");
  for (const [message, code] of [
    ["Save Vibe64 work", "vibe64_session_save_message_generic"],
    ["Changes\n\nSymptom: none.", "vibe64_session_save_message_generic"],
    ["", "vibe64_session_save_message_subject_invalid"],
    [42, "vibe64_session_save_message_subject_invalid"],
    ["Fix the PATH.", "vibe64_session_save_message_subject_invalid"],
    ["Fix the\u0007PATH", "vibe64_session_save_message_subject_invalid"],
    ["x".repeat(73), "vibe64_session_save_message_subject_invalid"],
    ["Fix the PATH\nSymptom: no blank line.", "vibe64_session_save_message_body_invalid"],
    ["Fix the PATH\n\nSymptom: a\u0000b.", "vibe64_session_save_message_body_invalid"],
    ["Fix the PATH\n\nSymptom: a\tb.", "vibe64_session_save_message_body_invalid"],
    [`Fix the PATH\n\n${"x".repeat(6001)}`, "vibe64_session_save_message_body_invalid"]
  ]) {
    assert.throws(() => sessionSaveStory(message), { code }, JSON.stringify(message));
  }
});

// 21 Dec 2026, Genesis's main: bc751fc's recorded subject was refused for its length, 2268fc4's for a quoted word at its
// end, each with the same general rule, and Save committed a generated subject. Quoted words are ordinary commit wording:
// only a subject wrapped whole in quotes is refused, and each refusal names its exact problem so the AI rewrites it.
test("a subject is refused for its exact problem, named, and quoted words inside it are ordinary wording", () => {
  for (const subject of ['Requests drop "deeply"', '"since commit" runs are full runs', "Accept `deep` runs", "Keep the user's 'old' word"]) {
    assert.equal(sessionSaveStory(subject), subject);
  }
  for (const [message, reason] of [
    ["x".repeat(81), /subject is 81 characters; at most 72/u],
    ['"Requests drop deeply"', /subject is wrapped in quotes/u],
    ["Fix the PATH.", /subject ends with a full stop/u],
    ["- Fix the PATH", /subject starts with a list or heading mark/u],
    ["", /has no subject/u]
  ]) {
    assert.throws(() => sessionSaveStory(message), (error) => {
      assert.equal(error.code, "vibe64_session_save_message_subject_invalid");
      assert.match(error.message, reason);
      assert.match(error.message, /Nothing was recorded\./u);
      return true;
    }, message);
  }
});

// The session store's metadata, and its session lock: one mutateSession at a time per session, as the real store's.
function metadataStore() {
  const values = new Map();
  let held = Promise.resolve();
  return {
    values,
    async mutateSession(_sessionId, operation) {
      const previous = held;
      let release;
      held = new Promise((resolve) => { release = resolve; });
      await previous;
      try {
        return await operation();
      } finally {
        release();
      }
    },
    async deleteMetadataValue(_sessionId, name) { values.delete(name); },
    async readMetadataValue(_sessionId, name) { return values.get(name) || ""; },
    async writeMetadataValue(_sessionId, name, value) { values.set(name, value); }
  };
}

// The AI's last word is the message it meant: a valid message recorded, then a refused one on the same work, once
// left the first in place, and Save committed it and erased the refusal without a word. A refusal now replaces the
// message before it, so Save names its commit itself and says why; a refusal written while a Save runs outlives it.
test("a refused message replaces the one recorded before it, and Save names its commit itself and says why", async () => {
  const store = metadataStore();
  const trees = async () => ({ [OWN_REPOSITORY_TREE]: "tree-1" });
  assert.equal(await recordSessionSaveMessage(store, "s1", "Describe the first half of the work", trees), "Describe the first half of the work");
  await assert.rejects(recordSessionSaveMessage(store, "s1", "x".repeat(81), trees), { code: "vibe64_session_save_message_subject_invalid" });
  assert.equal(store.values.has(SESSION_SAVE_MESSAGE_METADATA), false, "the earlier message is no longer the AI's");

  const story = await sessionSaveMessage(store, "s1", "", [OWN_REPOSITORY_TREE]);
  await story.compare(OWN_REPOSITORY_TREE, () => "tree-1");
  assert.equal(story.message, "", "Save names its commit itself");
  const saved = await story.spend({ ok: true });
  assert.match(saved.recordedMessageRefused, /its subject is 81 characters; at most 72/u);
  assert.equal(store.values.has(SESSION_SAVE_MESSAGE_REFUSED_METADATA), false, "once said, the refusal is spent");

  // A refusal the AI makes while a Save runs is about the work after it: that Save keeps it for the next one.
  store.values.set(SESSION_SAVE_MESSAGE_REFUSED_METADATA, "its subject is generic");
  const running = await sessionSaveMessage(store, "s1", "", [OWN_REPOSITORY_TREE]);
  store.values.set(SESSION_SAVE_MESSAGE_REFUSED_METADATA, "its subject ends with a full stop");
  await running.spend({ ok: true });
  assert.equal(store.values.get(SESSION_SAVE_MESSAGE_REFUSED_METADATA), "its subject ends with a full stop");
});

// Refusals are a few fixed sentences: the AI making the same mistake again while a Save ran wrote the very value that
// Save had read, so its spend erased the new refusal, and the next Save named its commit itself without a word.
test("a refusal written while a Save runs outlives it even in the same words as the one that Save read", async () => {
  const store = metadataStore();
  const trees = async () => ({ [OWN_REPOSITORY_TREE]: "tree-1" });
  await assert.rejects(recordSessionSaveMessage(store, "s1", "Save work", trees), { code: "vibe64_session_save_message_generic" });
  const running = await sessionSaveMessage(store, "s1", "", [OWN_REPOSITORY_TREE]);
  await assert.rejects(recordSessionSaveMessage(store, "s1", "Update files", trees), { code: "vibe64_session_save_message_generic" });
  const saved = await running.spend({ ok: true });
  assert.equal(saved.recordedMessageRefused, "its subject is generic", "that Save says why for the refusal it read");

  const next = await sessionSaveMessage(store, "s1", "", [OWN_REPOSITORY_TREE]);
  assert.equal((await next.spend({ ok: true })).recordedMessageRefused, "its subject is generic", "the later refusal stays");
  assert.equal((await (await sessionSaveMessage(store, "s1", "", [OWN_REPOSITORY_TREE])).spend({ ok: true })).recordedMessageRefused,
    undefined, "once said, it is spent");
});

// A Save's spend read the record, saw the message it used, and deleted it; a message the AI recorded between that read
// and the delete was deleted with it, and the next Save named its commit itself. Record and spend each hold the
// session's lock now, so the newer message waits for the spend and outlives it.
test("a message the AI records while a Save spends the one it read is kept for the next Save", async () => {
  const store = metadataStore();
  await recordSessionSaveMessage(store, "s1", "Describe the first half of the work", async () => ({ [OWN_REPOSITORY_TREE]: "tree-1" }));
  const story = await sessionSaveMessage(store, "s1", "", [OWN_REPOSITORY_TREE]);
  await story.compare(OWN_REPOSITORY_TREE, () => "tree-1");
  assert.equal(story.message, "Describe the first half of the work");

  let recording = null;
  const deleteValue = store.deleteMetadataValue;
  store.deleteMetadataValue = async (sessionId, name) => {
    if (name === SESSION_SAVE_MESSAGE_METADATA && !recording) {
      // The spend has read the record it is about to delete: the AI records its next message now.
      recording = recordSessionSaveMessage(store, "s1", "Describe the second half of the work",
        async () => ({ [OWN_REPOSITORY_TREE]: "tree-2" }));
      await new Promise((resolve) => setImmediate(resolve));
    }
    return deleteValue(sessionId, name);
  };
  await story.spend({ ok: true });
  assert.ok(recording, "the AI recorded while the spend ran");
  await recording;
  assert.equal(JSON.parse(store.values.get(SESSION_SAVE_MESSAGE_METADATA) || "{}").message, "Describe the second half of the work",
    "the spend deleted only the message it used");

  const next = await sessionSaveMessage(store, "s1", "", [OWN_REPOSITORY_TREE]);
  await next.compare(OWN_REPOSITORY_TREE, () => "tree-2");
  assert.equal(next.message, "Describe the second half of the work", "the newer message is the next Save's");
});

// An earlier release reads the stored refusal whole as its fault: written as JSON in the release that first read JSON, a
// rollback's next Save told the person the recorded message was refused: {"fault":"its subject is generic","id":"…"}.
// Stored data changes format over two releases (docs/state-upgrades.md): the fault stays plain text, its id beside it.
test("a refused message's fault is stored as plain text, as an earlier release reads it", async () => {
  const store = metadataStore();
  const trees = async () => ({ [OWN_REPOSITORY_TREE]: "tree-1" });
  await assert.rejects(recordSessionSaveMessage(store, "s1", "Save work", trees), { code: "vibe64_session_save_message_generic" });
  assert.equal(store.values.get(SESSION_SAVE_MESSAGE_REFUSED_METADATA), "its subject is generic");

  // A refusal kept as a record, `{ fault, id }`, is read as its fault.
  store.values.set(SESSION_SAVE_MESSAGE_REFUSED_METADATA, JSON.stringify({ fault: "its subject ends with a full stop", id: "later" }));
  const saved = await (await sessionSaveMessage(store, "s1", "", [OWN_REPOSITORY_TREE])).spend({ ok: true });
  assert.equal(saved.recordedMessageRefused, "its subject ends with a full stop");
  assert.equal(store.values.has(SESSION_SAVE_MESSAGE_REFUSED_METADATA), false);
});
