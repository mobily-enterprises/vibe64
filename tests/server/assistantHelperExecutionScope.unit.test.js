import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { createService as createDatabaseService } from "../../packages/vibe64-database-tools/src/server/service.js";
import {
  deleteSourceEditorExplanationAgentThread,
  readSourceEditorExplanationCleanupRecord
} from "../../packages/vibe64-source-editor/src/server/explanationRecords.js";
import {
  cleanupSourceEditorExplanations,
  deleteSourceEditorExplanation
} from "../../packages/vibe64-source-editor/src/server/explanationCleanup.js";
import { runAssistantHelperTurn } from "../../packages/vibe64-terminals/src/server/assistantHelperTurn.js";
import { createOpenCodeConversationPresentation } from "../../packages/vibe64-terminals/src/server/openCodeConversationPresentation.js";
import { createRetainedConversationHelper } from "../../packages/vibe64-terminals/src/server/retainedConversationHelper.js";
import { keepHelperOwner, projectHelperExecutions } from "../../packages/vibe64-terminals/src/server/helperExecutions.js";

// A helper's record (a session background task's, an artifact's) is the session's to write, so the execution id its
// cleanup stops must be one the helper's own turn reported: a record that names another session's execution, or one
// the session made up, stops nothing.

const profile = { profileId: "helper", workloadId: "session_title", providerId: "codex", revision: "helper-v1", model: "helper-model", thinking: "low",
  limits: { maxInputCharacters: 24000, maxOutputCharacters: 512, timeoutMs: 30000 },
  policy: { environmentAccess: false, networkAccess: false, repositoryWrite: false, tools: "none" },
  request: { allowProviderModelFallback: false, reasoning: true, summary: false } };

async function temporaryRoot(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-helper-execution-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function fixture(t, { events = [], saved = null, stateRoot: given = "" } = {}) {
  const stateRoot = given || await temporaryRoot(t);
  let record = saved?.(stateRoot) ?? null;
  const cleanups = [];
  const agent = {
    async resolveEphemeralExecutionProfile() { return profile; },
    async runEphemeralChatTurn(_scope, _input, options) {
      for (const event of events) await options.onEvent(event);
      return { ok: true, text: "done", executionProfile: profile };
    },
    async deleteEphemeralConversation(_scope, input) {
      cleanups.push({ conversationId: input.conversationId, cleanupExecutionId: input.cleanupExecutionId });
      return { ok: true };
    }
  };
  const run = () => runAssistantHelperTurn({
    agent,
    fail: (message, code, reason) => Object.assign(new Error(message), { code, reason }),
    prefix: "naming",
    profile: { profileId: "helper", workloadId: "session_title" },
    prompt: () => "Name it",
    promptLabel: "Name",
    record: {
      read: async () => record,
      write: async (helper) => { record = structuredClone(helper); },
      retire: async () => { record = null; }
    },
    resolveIdentity: async () => ({ connectionIdentity: "connection", selection: { engineId: "codex" } }),
    stableContext: "No tools.",
    stateRoot
  });
  return { cleanups, run };
}

test("a helper's cleanup stops the execution its own turn reported", async (t) => {
  const own = await fixture(t, { events: [{ type: "thread", threadId: "thread-1" }, { type: "helper-execution", executionId: "exec-own" }] });
  await own.run();
  assert.deepEqual(own.cleanups, [{ conversationId: "thread-1", cleanupExecutionId: "exec-own" }]);
});

test("a helper record the session wrote naming another execution stops nothing of it", async (t) => {
  const id = "naming_0b5e8c1e-0000-4000-8000-000000000001";
  const planted = await fixture(t, {
    events: [{ type: "thread", threadId: "thread-2" }],
    saved: (stateRoot) => ({
      scope: {
        id,
        workdir: path.join(stateRoot, "assistant-helpers", id, "workdir"),
        runtimeRoot: path.join(stateRoot, "assistant-helpers", id, "runtime")
      },
      conversationId: "thread-planted",
      executionId: "exec-of-another-session",
      selection: { engineId: "claude" }
    })
  });
  await planted.run();
  // Its conversation and AI are never used either (helperExecutions.js's kept owner): the planted record closes with no
  // native call, and only the helper's own turn is deleted, its execution unreported.
  assert.deepEqual(planted.cleanups, [{ conversationId: "thread-2", cleanupExecutionId: "" }],
    "the planted record's execution id is never handed to the stop");
});

// Every session's AI, its commands and its Preview run as the editor's own account, so whatever is below a project's
// runtime root but the editor's private state a session can write, the helper's own folder in assistant-helpers among it.
// The execution a helper's turn reported is kept in the project's private folder, never there.
test("an execution id the session also wrote beside the helper, below the project's runtime root, stops nothing", async (t) => {
  const stateRoot = path.join(await temporaryRoot(t), "projects", "app");
  const id = "naming_0b5e8c1e-0000-4000-8000-000000000002";
  const helperRoot = path.join(stateRoot, "assistant-helpers", id);
  await mkdir(helperRoot, { recursive: true });
  await writeFile(path.join(helperRoot, "execution-id"), "exec-of-another-session");
  const planted = await fixture(t, {
    stateRoot,
    events: [{ type: "thread", threadId: "thread-3" }],
    saved: () => ({
      scope: { id, workdir: path.join(helperRoot, "workdir"), runtimeRoot: path.join(helperRoot, "runtime") },
      conversationId: "thread-planted",
      executionId: "exec-of-another-session",
      selection: { engineId: "claude" }
    })
  });
  await planted.run();
  assert.deepEqual(planted.cleanups, [{ conversationId: "thread-3", cleanupExecutionId: "" }]);
});

test("a project's helper stops its own turn's execution, kept in the project's private folder", async (t) => {
  const stateRoot = path.join(await temporaryRoot(t), "projects", "app");
  const own = await fixture(t, { stateRoot, events: [{ type: "thread", threadId: "thread-4" }, { type: "helper-execution", executionId: "exec-own" }] });
  await own.run();
  assert.deepEqual(own.cleanups, [{ conversationId: "thread-4", cleanupExecutionId: "exec-own" }]);
});

function forgedHelper(stateRoot, id) {
  const helperRoot = path.join(stateRoot, "assistant-helpers", id);
  return {
    scope: { id, workdir: path.join(helperRoot, "workdir"), runtimeRoot: path.join(helperRoot, "runtime") },
    conversationId: "thread-forged",
    executionId: "exec-of-another-session",
    selection: { engineId: "codex" }
  };
}

// A helper's record names the conversation its cleanup deletes and the AI, so the credential, it deletes with; a session
// can rewrite it. Each kind's cleanup takes them from the owner its own turn kept (helperExecutions.js keepHelperOwner),
// never from the record, and a record with no kept owner closes with no native call (128-2b).
const OWN_OWNER = { conversationId: "thread-own", selection: { engineId: "codex", modelId: "own-model" } };

/** Keeps the helper's owner as its own turn would have, when `kept`. */
async function keptOwner(kept, keptRoot, id) {
  if (kept) await keepHelperOwner(keptRoot, id, OWN_OWNER);
}

/** What each native call was handed: the conversation, the AI selection and the execution to stop. */
const nativeCall = (input, options) => ({
  conversationId: input.conversationId,
  selection: options?.assistantSelection,
  cleanupExecutionId: input.cleanupExecutionId
});

/** The native calls a forged record may make: none without a kept owner, else only the kept owner's. */
const expectedCalls = (kept) => kept ? [{ ...OWN_OWNER, cleanupExecutionId: "" }] : [];

for (const kept of [false, true]) {
  const which = kept ? "deletes only its kept owner's conversation with its kept AI" : "with no kept owner makes no native call";
  test(`a database question's receipt the session wrote naming another conversation, AI and execution ${which}`, async (t) => {
    const root = await temporaryRoot(t);
    const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: path.join(root, "runtime") });
    const sessionId = "forged-database";
    await store.createSession({ sessionId, runtimeKind: "genesis" });
    const runtime = { stateRoot: root, store, getSession: (id) => store.readSession(id), getSessionWithoutSource: (id) => store.readSession(id) };
    const id = "database_0b5e8c1e-0000-4000-8000-000000000003";
    await keptOwner(kept, projectHelperExecutions(root), id);
    await store.writeJsonArtifact(sessionId, `database/assistant-tasks/${"c".repeat(20)}.json`, forgedHelper(root, id));
    const cleanups = [];
    const project = { createRuntime: async () => runtime, createRuntimeWithoutSource: async () => runtime, createSessionStore: async () => store,
      localDatabaseServers: async () => ({ managed: true, databases: [] }),
      sessionDatabaseEnvironment: () => assert.fail("Cleanup must not connect to a database") };
    const service = createDatabaseService({ logger: { info() {}, warn() {} }, publishLayoutChanged: async () => {}, sourceEditor: {}, project,
      terminals: { async deleteEphemeralAgentConversation(_scope, input, options) { cleanups.push(nativeCall(input, options)); return { ok: true }; } } });
    assert.equal((await service.closeAssistantsForSession(sessionId, { runtime })).ok, true);
    assert.deepEqual(cleanups, expectedCalls(kept), "the forged receipt's conversation, AI and execution are never used");
  });

  test(`a source explanation's ledger record the session wrote naming another conversation, AI and execution ${which}`, async (t) => {
    const root = await temporaryRoot(t);
    const sourceEditorTempRoot = path.join(root, "tmp");
    await mkdir(sourceEditorTempRoot, { recursive: true });
    const id = "source_0b5e8c1e-0000-4000-8000-000000000004";
    await keptOwner(kept, projectHelperExecutions(root), id);
    const helper = { ...forgedHelper(root, id), actorIdentity: "" };
    await writeFile(path.join(sourceEditorTempRoot, "source-editor-explanation-cleanup.json"), JSON.stringify({
      version: 1, records: [{ id: "exp_forged", helper, agentThreadId: "thread-forged", agentTurnId: "turn-forged" }]
    }));
    const context = { allExplanations: true, runtime: { stateRoot: root }, sessionId: "forged-source", sourceEditorTempRoot };
    const record = await readSourceEditorExplanationCleanupRecord(context, "exp_forged");
    assert.equal(record.helper.executionId, "", "a stop reads the record with no execution of its own");
    assert.equal(record.helper.conversationId, kept ? "thread-own" : "", "nor its conversation");
    const cleanups = [];
    await deleteSourceEditorExplanationAgentThread(context, { helper }, { terminals: {
      async deleteEphemeralAgentConversation(_scope, input, options) { cleanups.push(nativeCall(input, options)); return { ok: true }; }
    } });
    assert.deepEqual(cleanups, expectedCalls(kept), "the forged record's conversation, AI and execution are never used");
  });

  test(`a progress summary's record the session wrote in its agent run history naming another conversation, AI and execution ${which}`, async (t) => {
    const root = await temporaryRoot(t);
    const id = "reasoning_0b5e8c1e-0000-4000-8000-000000000005";
    await keptOwner(kept, projectHelperExecutions(root), id);
    const helper = forgedHelper(root, id);
    const cleanups = [];
    const presentation = createOpenCodeConversationPresentation({
      logger: { info() {}, warn() {}, error() {} },
      getAssistantManager: () => ({
        async deleteEphemeralConversation(_scope, input, options) { cleanups.push(nativeCall(input, options)); return { ok: true }; }
      }),
      turns: new Map(),
      temporaryConversations: new Map(),
      publishSessionChanged: async () => {}
    });
    await presentation.cleanupReasoningSummary({ sessionId: "forged-progress", vibe64User: null, runtime: { stateRoot: root, store: {
      readAgentRun: async () => ({ reasoningSummaryHelper: helper }),
      writeAgentRunEvent: async () => ({})
    } } });
    assert.deepEqual(cleanups, expectedCalls(kept), "the forged record's conversation, AI and execution are never used");
  });
}

// A ledger record that names only a thread, with no helper, has no kept owner: nothing the editor kept names its
// conversation, so neither a session close's cleanup nor a delete hands the ledger's thread id to the session's own
// agent, where it would delete whatever thread of that agent the session named.
test("a source explanation's ledger record the session wrote naming only a thread deletes nothing in the session's own agent", async (t) => {
  const root = await temporaryRoot(t);
  const sourceEditorTempRoot = path.join(root, "tmp");
  await mkdir(sourceEditorTempRoot, { recursive: true });
  const ledger = path.join(sourceEditorTempRoot, "source-editor-explanation-cleanup.json");
  const plant = () => writeFile(ledger, JSON.stringify({ version: 1, records: [
    { id: "exp_thread_only", agentThreadId: "thread-of-the-session-agent", agentTurnId: "turn-forged", sessionId: "forged-source" }
  ] }));
  const context = { allExplanations: true, runtime: { stateRoot: root }, sessionId: "forged-source", sourceEditorTempRoot };
  const calls = [];
  const terminals = {
    async deleteDetachedAgentChatThread(sessionId, input) { calls.push({ sessionId, threadId: input.threadId }); return { ok: true }; },
    async deleteEphemeralAgentConversation(_scope, input, options) { calls.push(nativeCall(input, options)); return { ok: true }; }
  };
  await plant();
  const record = await readSourceEditorExplanationCleanupRecord(context, "exp_thread_only");
  assert.equal(record.agentThreadId, "thread-of-the-session-agent", "the ledger names the thread");
  assert.equal((await deleteSourceEditorExplanationAgentThread(context, record, { terminals })).ok, true);
  const closed = await cleanupSourceEditorExplanations(context, {}, { all: true, explanationChats: new Map(), explanationTurns: new Map(),
    terminals });
  assert.equal(closed.remainingCount, 0, "the record is closed");
  await plant();
  assert.equal((await deleteSourceEditorExplanation(context, "exp_thread_only", { explanationChats: new Map(), explanationTurns: new Map(),
    terminals })).deleted, true);
  assert.deepEqual(calls, [], "the ledger's thread id is never handed to the session's agent");
});

test("a retained Helper's receipt naming another execution stops nothing of it, and its own turn's is stopped", async (t) => {
  const root = await temporaryRoot(t);
  let saved = forgedHelper(root, "review_0b5e8c1e-0000-4000-8000-000000000006");
  saved.scope = { id: saved.scope.id, workdir: path.join(root, saved.scope.id, "workdir"), runtimeRoot: path.join(root, saved.scope.id, "runtime") };
  const cleanups = [];
  const helper = createRetainedConversationHelper({
    root,
    scopePrefix: "review",
    receipt: { read: () => saved, write: async (value) => { saved = value && structuredClone(value); } },
    terminals: {
      async deleteEphemeralAgentConversation(_scope, input) { cleanups.push(input.cleanupExecutionId); return { ok: true }; },
      async resolveAssistantPurpose() { return { available: true, effectiveSelection: { engineId: "codex" }, connectionIdentity: "connection" }; },
      async resolveEphemeralAgentExecutionProfile() { return profile; },
      async runEphemeralAgentChatTurn(_scope, _input, options) {
        await options.onEvent({ type: "thread", threadId: "thread-own" });
        await options.onEvent({ type: "helper-execution", executionId: "exec-own" });
        return { ok: true, status: "completed", text: "{}" };
      }
    }
  });
  await helper.runHelper({}, { workloadId: "session_title", stableContext: "No tools.", promptLabel: "Review", data: {},
    signal: new AbortController().signal });
  // The forged receipt kept no owner, so its close makes no native call; the Helper's own turn is deleted with what it
  // kept.
  assert.deepEqual(cleanups, ["exec-own"]);
});
