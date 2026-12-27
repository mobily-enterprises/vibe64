import assert from "node:assert/strict";
import path from "node:path";
import process from "node:process";
import test, { afterEach } from "node:test";
import { createConversationRuntime } from "@jskit-ai/assistant-core/server/conversation";
import { AppError } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createAssistantRoutingStore } from "@local/vibe64-core/server/assistantRoutingStore";
import { currentProjectRequestContext, runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { flushSessionTimeline } from "@local/vibe64-core/server/sessionTimeline";
import { readSessionTimeline } from "@local/vibe64-core/server/sessionTimelineCli";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { runVibe64AgentWriteExclusive } from "@local/vibe64-runtime/server/agentWriteLock";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { resolveVibe64AssistantSelection, serializeVibe64AssistantSelection } from "@local/vibe64-runtime/shared";
import { createAiTaskActions } from "../../packages/vibe64-ai-tasks/src/server/aiTaskActions.js";
import { createAiTaskKinds } from "../../packages/vibe64-ai-tasks/src/server/aiTaskKinds.js";
import { createAiTask } from "../../packages/vibe64-ai-tasks/src/server/aiTaskMachine.js";
import { Vibe64AiTasksFeature } from "../../packages/vibe64-ai-tasks/src/server/Vibe64AiTasksFeature.js";
import { createAiTaskSave } from "../../packages/vibe64-ai-tasks/src/server/hostKinds.js";
import { aiTaskInput, aiTaskStartInput } from "../../packages/vibe64-ai-tasks/src/server/inputSchemas.js";
import { createAiTasksService } from "../../packages/vibe64-ai-tasks/src/server/service.js";
import { createSessionAgentManager } from "../../packages/vibe64-terminals/src/server/agent/sessionAgentManager.js";
import { createSessionAttachments } from "../../packages/vibe64-terminals/src/server/sessionAttachments.js";
import { createSessionConversations } from "../../packages/vibe64-terminals/src/server/sessionConversations.js";
import { createServerRun } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import { sessionAgentManagerDefaults } from "../fixtures/sessionAgentManagerDefaults.js";
import { NO_ACTIONS } from "../fixtures/terminalsServiceCollaborators.js";
import { projectRuntimeRoot, sourceMetadata, withTemporaryRoot } from "./vibe64TestHelpers.js";

configureStudioProjectContext({ env: process.env });

const SESSION = "one";
const OWNER = { id: "owner", role: "owner", displayName: "Owner" };
const conflictFailure = {
  status: "failed",
  code: "vibe64_session_update_conflict",
  error: "2 files need review before this session can update.",
  conflictPaths: ["a.js", "b.js"],
  conflictRecovery: { reviewId: "review-1", conflictPaths: ["a.js", "b.js"] }
};
const conflictResult = (reviewId = "review-2", paths = ["a.js"]) => ({
  ok: false,
  code: "vibe64_session_update_conflict",
  error: `${paths.length} files need review.`,
  details: { conflictPaths: paths, conflictRecovery: { reviewId, conflictPaths: paths } }
});
const never = () => new Promise(() => {});
// The project a server that holds "alpha" names (ProjectService.currentProjectSlug()): the request's, else its own.
const currentProjectSlug = () => String(currentProjectRequestContext()?.slug || "alpha");

const saveFailure = { status: "failed", code: "vibe64_session_save_git_failed", error: "The pre-commit hook failed.", operationId: "save-1" };
const setupFailure = { status: "failed", diagnostic: "npm ci failed: ERESOLVE could not resolve.", transcript: "$ npm ci\nnpm error ERESOLVE", updatedAt: "t1" };
const DEVELOPER = { name: "developer", type: "username", value: "developer" };
const onboardingAt = (state, diagnostics = []) => ({ ok: true, available: true, inspection: { state, nextAction: "repair", diagnostics } });
// A Data overview read: present with a definition, and the tables nobody reviewed yet.
const overviewRead = ({ present = true, error = "", unreviewed = [], missing = [] } = {}) => ({ ok: true, valid: !error && !missing.length,
  overview: { present, hash: present ? "h1" : "", error, definition: { version: 1, actors: [] } },
  coverage: { unreviewed, missing, missingRelationships: [], others: [] },
  schema: { tables: [{ qualifiedName: "public.items", reference: "items" }, { qualifiedName: "public.orders", reference: "orders" }] } });

async function taskFixture(root, { updateFailure = conflictFailure, saveFailed = null, setupFailed = null, hostKinds = [] } = {}) {
  const selection = { engineId: "codex", modelProviderId: "openai", agentId: "codex", modelId: "main-model", variantId: "high",
    catalogRevision: `sha256:${"a".repeat(64)}` };
  const capabilities = { engineId: "codex", transportId: "codex_app_server", revision: `sha256:${"b".repeat(64)}`, defaults: selection,
    agents: [{ id: "codex", mode: "primary" }],
    modelProviders: [{ id: "openai", connected: true, models: [{ id: "main-model", status: "available", variants: [{ id: "high" }] }] }] };
  const store = createVibe64SessionStore({ projectContextRoot: root, projectRuntimeRoot: projectRuntimeRoot(root) });
  await store.createSession({ runtimeKind: "genesis", sessionId: SESSION, metadata: {
    ...sourceMetadata(root, SESSION), assistant_selection: serializeVibe64AssistantSelection(selection)
  } });
  if (updateFailure) await store.writeBackgroundTaskEvent(SESSION, "update-session", { patch: updateFailure });
  if (saveFailed) await store.writeBackgroundTaskEvent(SESSION, "save-work", { patch: saveFailed });
  const runtime = { store, stateRoot: projectRuntimeRoot(root), getSession: id => store.readSession(id),
    getSessionWithoutSource: async id => ({ ...await store.readSession(id), workspaceSetup: server.workspaceSetup }),
    listSessionSummaries: async () => [{ sessionId: SESSION }] };
  const project = { createRuntime: async () => runtime, createRuntimeWithoutSource: async () => runtime, currentProjectSlug,
    readOnboarding: input => server.onboarding(input) };
  const attachments = createSessionAttachments({ project, env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "uploads") } });
  // The AI outlives any server, as the real one does: restarts keep this state.
  const native = { status: "ready", runId: "", text: "", accepted: new Set(), turns: [], stops: 0, conversations: 0, startError: null };
  const sessionAgent = {
    async inspectAssistantPurposes() { return {}; },
    async assistantAccess() { return { canUse: true }; },
    async requireAssistantAccess() {},
    async requireAssistantAccessForSelection() {},
    async resolveSelection(input) { return resolveVibe64AssistantSelection(capabilities, input); },
    async createConversation() { native.conversations += 1; return { ok: true, conversationId: "native" }; },
    async readConversation(_id, input) {
      return { ok: true, status: native.status, runId: native.runId, text: native.text, admitted: native.accepted.has(input.messageId) };
    },
    async startConversationTurn(_id, input) {
      if (native.startError) throw native.startError;
      await input.onPromptSending?.({ threadId: input.conversationId });
      native.turns.push({ id: input.messageId, message: input.message, schema: input.outputSchema });
      native.accepted.add(input.messageId);
      native.runId = `turn-${native.turns.length}`;
      native.status = "inProgress";
      native.text = "";
      return { ok: true, runId: native.runId, status: "inProgress" };
    },
    async stopConversation() { native.stops += 1; native.status = "interrupted"; return { ok: true }; },
    async deleteConversation() { return { ok: true }; }
  };
  const routingStore = createAssistantRoutingStore({ systemRoot: root });
  const role = { ...resolveVibe64AssistantSelection(capabilities, { ...selection, catalogRevision: capabilities.revision }), selectionSource: "explicit" };
  await routingStore.write({ owner: { senior: role, junior: role, quickHelper: role, router: role, fix: { follows: "junior" } }, nonOwner: {} }, 0);
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults,
    providers: [{ id: "codex", transportId: capabilities.transportId, capabilities: async () => capabilities }],
    readRoutingConfiguration: () => routingStore.read(),
    readAssistantAccess: async () => ({ available: true, ownerOnly: false, connectionIdentity: "fixture-connection" }) });
  Object.assign(sessionAgent, { resolveAssistantPurpose: (input, options) => manager.resolveAssistantPurpose(input, options) });
  const updates = [];
  const published = [];
  const saves = [];
  const setups = [];
  const signIns = [];
  const server = {
    update: async () => ({ ok: true }),
    save: async () => ({ ok: true }),
    inspect: async () => ({ ok: true, unsaved: true, destination: { mode: "github", branch: "main" } }),
    setup: async () => ({ ok: true, workspaceSetup: { status: "succeeded" } }),
    signIn: async () => ({ ok: true }),
    onboarding: async () => onboardingAt("ready"),
    overview: async () => overviewRead(),
    // What a chat's records publish: a scenario can hold it, as a slow host does.
    publishConversation: async () => {},
    // The main chat's turn, as terminals reports it: null while the main chat is idle.
    mainTurn: null,
    workspaceSetup: setupFailed || { status: "succeeded" }
  };

  /** A fresh server over the same store and the same AI. `terminalsWrap` injects a crash. */
  function boot({ terminalsWrap = terminals => terminals, serverRun } = {}) {
    let conversations;
    const conversationRuntime = createConversationRuntime({
      authorize: async () => true,
      host: { conversation: ({ id, context }) => conversations.conversationBinding(id, context) }
    });
    let aiTasks;
    conversations = createSessionConversations({
      systemRoot: root, serverRun, sessionAgent, conversationRuntime, attachments, actions: NO_ACTIONS, logger: silentLogger,
      prepareAgentSkills: async () => {},
      prepareSelection: async () => {},
      readSessionContext: async (sessionId, options = {}) => ({ ...options, runtime, session: await runtime.getSession(sessionId) }),
      routingWaitMs: 10_000,
      runAgentWrite: async (sessionId, options, operation, lockOptions) => {
        const result = await runVibe64AgentWriteExclusive(runtime, sessionId, async () => {
          const session = await runtime.getSession(sessionId);
          return operation({ ...options, runtime, session });
        }, lockOptions);
        return result.value;
      },
      publishSessionChanged: async () => {},
      publishConversation: (...args) => server.publishConversation(...args),
      conversationTurns: {
        admitted: (sessionId, turn) => aiTasks.onTurnAdmitted({ sessionId, ...turn }),
        starting: (sessionId, turn) => aiTasks.onTurnStarting({ sessionId, ...turn }),
        settled: (sessionId, conversationId, failure = null) => aiTasks.onTurnSettled({ sessionId, conversationId, failure })
      }
    });
    const sessions = {
      async updateSessionWork(sessionId, input) {
        updates.push(input);
        return server.update(input);
      },
      async saveSessionWork(sessionId, input) {
        saves.push(input);
        return server.save(input);
      },
      inspectSessionWork: () => server.inspect(),
      async retryWorkspaceSetup(sessionId, input) {
        setups.push({ input });
        return server.setup(input);
      }
    };
    const terminals = { ...terminalsWrap(conversations), async verifyPreviewIdentity(sessionId, input) {
      signIns.push(input);
      return server.signIn(input);
    }, async agentSessionState(sessionId, { session }) {
      // The engine is chosen from the session's own record, so the caller passes it.
      assert.equal(session?.sessionId, sessionId);
      return { turn: server.mainTurn };
    }, sessionAssistantWorking(session) {
      assert.equal(session?.sessionId, SESSION);
      return server.assistantWorking === true;
    } };
    aiTasks = createAiTasksService({
      databaseTools: { readOverview: input => server.overview(input) },
      // A host's kinds are made from the same owners as public's own.
      hostKinds: hostKinds.map(make => make({ sessions, terminals })),
      logger: silentLogger,
      project,
      publishSessionChanged: async (_id, event) => { published.push(event); },
      sessions,
      terminals
    });
    return { aiTasks, conversations };
  }

  const start = (aiTasks, by = OWNER, kind = "update", input = {}) => aiTasks.start(SESSION, { kind, input, vibe64User: by });
  // The person's own press of Fix it with AI (the action's personTyped), which alone starts a kind that ends in Save.
  const press = (aiTasks, by = OWNER, kind = "update", input = {}) =>
    aiTasks.start(SESSION, { kind, input, vibe64User: by, byPerson: true });
  const quiet = aiTasks => aiTasks.resumeInterruptedTasks();
  const task = async id => (await store.readSessionConversation(SESSION, id))?.task;

  /** The AI finishes its turn and Vibe64 hears of it, with no browser anywhere. */
  async function finishTurn(running, { kind = "complete", message = "Merged both sides.", report = "Merged both sides." } = {}) {
    Object.assign(native, { status: "completed", text: JSON.stringify({ kind, message, report }) });
    await running.conversations.afterTemporaryTurn(SESSION, { conversationId: "native",
      temporaryRun: { active: false, state: "completed", providerTurnId: native.runId } });
    await quiet(running.aiTasks);
  }

  return { boot, finishTurn, native, press, published, quiet, root, runtime, saves, server, setups, signIns, start, store, task, updates };
}

function withFixture(run, options) {
  return withTemporaryRoot(async (root) => run(await taskFixture(root, options)));
}

test("a started task reaches the AI once, on the Fix route, with the result schema", () => withFixture(async (f) => {
  const { aiTasks } = f.boot();
  const started = await f.start(aiTasks);
  assert.equal(started.task.title, "Fix Update");
  assert.equal(started.task.problem.summary, "Update found conflicts in 2 files.");
  assert.equal(started.task.pending, undefined, "a browser never sees what the task owes");
  await f.quiet(aiTasks);
  const saved = await f.task(started.task.id);
  assert.equal(saved.phase, "working");
  assert.equal(saved.pending, null);
  assert.equal(f.native.turns.length, 1);
  assert.match(f.native.turns[0].message, /Help resolve this Vibe64 Update problem/);
  assert.match(f.native.turns[0].message, /\[Vibe64 saved version\]/);
  assert.deepEqual(f.native.turns[0].schema.properties.kind.enum, ["cannot", "complete", "question"]);
}));

// On a slow host the send still records the turn (its receipt, the chat's binding, its transcript, the routed
// request's delivery) well after the AI took it; here those records wait on a promise the test holds.
async function heldAfterAdmission(f) {
  let release;
  const recorded = new Promise(resolve => { release = resolve; });
  f.server.publishConversation = async () => { if (f.native.accepted.size > 0) await recorded; };
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  const driving = f.quiet(running.aiTasks);
  await waitFor(() => f.native.accepted.size === 1, "The AI never took the task's first turn.");
  return { driving, release, running, task };
}

test("a task is working once its AI admits the first turn, while Vibe64 still records the send", () => withFixture(async (f) => {
  const { driving, release, task } = await heldAfterAdmission(f);
  await waitFor(async () => (await f.task(task.id)).phase === "working", "The task stayed Starting while its AI worked.");
  release();
  await driving;
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "working");
  assert.equal(saved.pending, null);
  assert.deepEqual(saved.log.map(entry => entry.text).filter(text => text === "The AI started."), ["The AI started."]);
}));

test("a chat whose message is still being sent shows its turn working, never an unconfirmed request to recover", () => withFixture(async (f) => {
  const { driving, release, running, task } = await heldAfterAdmission(f);
  const chat = await running.conversations.conversationBinding(SESSION, {
    runtime: f.runtime, session: await f.runtime.getSession(SESSION), temporaryConversationId: task.id
  });
  const shown = await chat.read({ runtime: f.runtime, session: await f.runtime.getSession(SESSION) });
  assert.equal(shown.phase, "working");
  assert.equal(shown.status, "working");
  assert.equal(shown.pendingRequest, null);
  release();
  await driving;
  const after = await chat.read({ runtime: f.runtime, session: await f.runtime.getSession(SESSION) });
  assert.equal(after.status, "working");
  assert.equal(after.pendingRequest, null);
}));

test("a completed repair runs Update on the server with no browser, and the task ends Done", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  await f.finishTurn(running);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "done");
  assert.equal(saved.message, "Session updated. Your changes were preserved. Nothing was pushed.");
  assert.equal(saved.report, "Merged both sides.");
  assert.equal(f.updates.length, 1);
  assert.equal(f.updates[0].reviewedConflictId, "review-1");
  assert.equal(f.updates[0].aiTaskId, task.id);
  assert.equal(f.updates[0].vibe64User.id, "owner");
}));

// Automatic save's Update stopped: Vibe64 runs Fix Update itself (repairUpdate, sessions' updateRepair) and waits for the
// task to end, with no poll: the write that ends it answers.
/** The session's one AI task, as saved: read from the store, so no read wakes a drive the test would leave running. */
async function openTask(f) {
  return (await f.store.listSessionConversations(SESSION)).find(record => record.task);
}

/** Vibe64's own Fix Update, once its task has started and its AI works: the start runs while the fix is awaited. */
async function repairStarted(f, running) {
  const repairing = running.aiTasks.repairUpdate(SESSION, { vibe64User: OWNER });
  await waitFor(async () => (await openTask(f))?.task.phase === "working", "Vibe64's Fix Update never started working.");
  await f.quiet(running.aiTasks);
  return { repairing, shown: await openTask(f) };
}

test("Vibe64's own Fix Update answers once its task ends Done, in Update's words", () => withFixture(async (f) => {
  const running = f.boot();
  let answer = null;
  const { repairing, shown } = await repairStarted(f, running);
  void repairing.then((value) => { answer = value; });
  assert.equal(shown.task.title, "Fix Update");
  assert.equal(shown.task.startedBy.id, "owner", "started as the automatic save's person");
  assert.equal(shown.task.phase, "working");
  assert.equal(answer, null, "it waits while the AI works");
  await f.finishTurn(running);
  assert.deepEqual(await repairing, { done: true, outcome: "Session updated. Your changes were preserved. Nothing was pushed." });
  assert.equal(f.updates.length, 1, "the fix's own check ran Update");
  assert.equal(f.updates[0].aiTaskId, shown.conversationId);
  running.aiTasks.closeRunner();
}));

test("Vibe64's own Fix Update answers Not done with how it ended, and is refused while another AI task is open", () => withFixture(async (f) => {
  const running = f.boot();
  const { repairing, shown } = await repairStarted(f, running);
  await running.aiTasks.cancel(SESSION, { taskId: shown.conversationId, vibe64User: OWNER });
  await f.quiet(running.aiTasks);
  assert.equal((await f.task(shown.conversationId)).phase, "not_done");
  assert.deepEqual(await repairing, { done: false, outcome: "it was cancelled" });
  assert.equal(f.updates.length, 0);

  // The person's Fix Save is open: Fix Update can't start, and says why.
  await running.aiTasks.close(SESSION, { taskId: shown.conversationId, vibe64User: OWNER });
  await f.press(running.aiTasks, OWNER, "save");
  await f.quiet(running.aiTasks);
  await assert.rejects(running.aiTasks.repairUpdate(SESSION, { vibe64User: OWNER }), (error) => {
    assert.equal(error.code, "vibe64_ai_task_open");
    return true;
  });
  running.aiTasks.closeRunner();
}, { saveFailed: saveFailure }));

test("a wait for Fix Update's end ends with the runner, so a server's shutdown never waits for it", () => withFixture(async (f) => {
  const running = f.boot();
  const { repairing, shown } = await repairStarted(f, running);
  running.aiTasks.closeRunner();
  const answer = await repairing;
  assert.equal(answer.done, false);
  assert.match(answer.outcome, /^the server stopped while it ran/u);
  assert.equal((await f.task(shown.conversationId)).phase, "working", "the task itself is left for the next server to pick up");
}));

test("a completed Save repair runs Save on the server to the session's destination, and the task ends Done", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.press(running.aiTasks, OWNER, "save");
  assert.equal(task.title, "Fix Save");
  assert.equal(task.problem.summary, "The pre-commit hook failed.");
  await f.quiet(running.aiTasks);
  assert.match(f.native.turns[0].message, /Help resolve this Vibe64 Save problem/);
  await f.finishTurn(running);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "done");
  assert.equal(saved.message, "Session saved. Your work was pushed.");
  assert.equal(f.saves.length, 1);
  assert.deepEqual(f.saves[0].destinationReview, { mode: "github", branch: "main" });
  assert.equal(f.saves[0].aiTaskId, task.id);
  assert.equal(f.updates.length, 0);
}, { updateFailure: null, saveFailed: saveFailure }));

test("Fix Save, whose check runs Save, starts only from the person's own press: Colleague's start is refused, nothing saved", () => withFixture(async (f) => {
  const running = f.boot();
  // Colleague's vibe64.ai-tasks.start { kind: "save" } (byPerson false: personTyped is never true for a tool call).
  await assert.rejects(f.start(running.aiTasks, OWNER, "save"), (error) => {
    assert.equal(error.code, "vibe64_ai_task_person_only");
    assert.equal(error.status, 403);
    assert.match(error.message, /^Only the person starts Fix Save, with its button: .*Nothing started\.$/u);
    return true;
  });
  await f.quiet(running.aiTasks);
  assert.deepEqual((await running.aiTasks.list(SESSION)).tasks, [], "no task opened");
  assert.equal(f.native.turns.length, 0, "no AI turn");
  assert.equal(f.saves.length, 0, "and Save never ran");
  // The person's own press of the same problem starts it.
  const { task } = await f.press(running.aiTasks, OWNER, "save");
  assert.equal(task.title, "Fix Save");
}, { updateFailure: null, saveFailed: saveFailure }));

test("Fix Save waits while the main chat's AI works, names when it started, and saves when that turn ends", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.press(running.aiTasks, OWNER, "save");
  await f.quiet(running.aiTasks);
  f.server.mainTurn = { active: true, startedAt: "2026-11-09T10:15:00.000Z" };
  await f.finishTurn(running);
  const waiting = await f.task(task.id);
  assert.equal(waiting.phase, "checking");
  assert.equal(waiting.waiting, true);
  assert.equal(waiting.message, "Save waits for the main chat's AI to finish");
  assert.equal(waiting.mainChatSince, "2026-11-09T10:15:00.000Z");
  assert.deepEqual(waiting.check.whileAiWorks, {
    action: "Save now",
    note: "Vibe64 saves as soon as it finishes. Save now includes its unfinished changes."
  });
  assert.equal(f.saves.length, 0, "Save waits rather than include the AI's unfinished changes");
  f.server.mainTurn = { active: false };
  await running.aiTasks.onTurnSettled({ sessionId: SESSION, conversationId: "", failure: null });
  await f.quiet(running.aiTasks);
  assert.equal((await f.task(task.id)).phase, "done");
  assert.equal(f.saves.length, 1);
  running.aiTasks.closeRunner();
}, { updateFailure: null, saveFailed: saveFailure }));

test("Fix Save waits while the main chat's AI is between a workflow's turns, offering its choices, and saves once it is done", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.press(running.aiTasks, OWNER, "save");
  await f.quiet(running.aiTasks);
  f.server.mainTurn = { active: false };
  f.server.assistantWorking = true;
  await f.finishTurn(running);
  const waiting = await f.task(task.id);
  assert.equal(waiting.waiting, true);
  assert.equal(waiting.message, "Save waits for the main chat's AI to finish");
  assert.ok(!Number.isNaN(Date.parse(waiting.mainChatSince)), "the wait names when it began, so its choices show");
  assert.equal(f.saves.length, 0);
  f.server.assistantWorking = false;
  await running.aiTasks.onTurnSettled({ sessionId: SESSION, conversationId: "", failure: null });
  await f.quiet(running.aiTasks);
  assert.equal((await f.task(task.id)).phase, "done");
  assert.equal(f.saves.length, 1);
  running.aiTasks.closeRunner();
}, { updateFailure: null, saveFailed: saveFailure }));

test("Save now saves a waiting Fix Save at once while the main chat's AI keeps working", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.press(running.aiTasks, OWNER, "save");
  await f.quiet(running.aiTasks);
  f.server.mainTurn = { active: true, startedAt: "2026-11-09T10:15:00.000Z" };
  await f.finishTurn(running);
  assert.equal((await f.task(task.id)).waiting, true);
  await running.aiTasks.check(SESSION, { taskId: task.id, whileAiWorks: true, vibe64User: OWNER });
  await f.quiet(running.aiTasks);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "done");
  assert.equal(saved.message, "Session saved. Your work was pushed.");
  assert.equal(f.saves.length, 1);
  running.aiTasks.closeRunner();
}, { updateFailure: null, saveFailed: saveFailure }));

test("Fix Update runs Update while the main chat's AI works: it waits only for its own conversation", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  f.server.mainTurn = { active: true, startedAt: "2026-11-09T10:15:00.000Z" };
  await f.finishTurn(running);
  assert.equal((await f.task(task.id)).phase, "done");
  assert.equal(f.updates.length, 1);
}));

test("Fix Update tries Update again when a commit was made in the session while Update ran", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  f.server.update = async () => ({ ok: false, code: "vibe64_session_update_head_moved", error: "A Git commit was made in this session while Update ran." });
  await f.finishTurn(running);
  const waiting = await f.task(task.id);
  assert.equal(waiting.waiting, true);
  assert.equal(waiting.message, "A commit was made in this session while Update ran, so Vibe64 tries again shortly");
  f.server.update = async () => ({ ok: true });
  await running.aiTasks.onTurnSettled({ sessionId: SESSION, conversationId: "", failure: null });
  await f.quiet(running.aiTasks);
  assert.equal((await f.task(task.id)).phase, "done");
  assert.equal(f.updates.length, 2);
  running.aiTasks.closeRunner();
}));

test("a Save only a person can settle stops for them without asking the AI again", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.press(running.aiTasks, OWNER, "save");
  await f.quiet(running.aiTasks);
  f.server.save = async () => ({ ok: false, code: "vibe64_session_repository_review_changed", error: "The destination changed." });
  await f.finishTurn(running);
  const stuck = await f.task(task.id);
  assert.equal(stuck.phase, "needs_you");
  assert.equal(stuck.reason, "check_stuck");
  assert.equal(stuck.message, "Save needs your review of where it goes. Choose Save, review it, then Check now.");
  assert.equal(f.native.turns.length, 1);
}, { updateFailure: null, saveFailed: saveFailure }));

test("work a person saved meanwhile ends the Save fix Done without saving again", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.press(running.aiTasks, OWNER, "save");
  await f.quiet(running.aiTasks);
  await f.store.writeBackgroundTaskEvent(SESSION, "save-work", { patch: { status: "ready", code: "", error: "" } });
  f.server.inspect = async () => ({ ok: true, unsaved: false, destination: { mode: "github", branch: "main" } });
  await f.finishTurn(running);
  assert.equal((await f.task(task.id)).phase, "done");
  assert.equal(f.saves.length, 0);
}, { updateFailure: null, saveFailed: saveFailure }));

/**
 * A host's own kind, as a host adds one: its check saves the AI's repair through public's Save, then runs the
 * host's own step as the person who started the task.
 * @param {string[]} hostRuns who each run of the host's step ran as
 */
function hostStepKind(hostRuns) {
  return ({ sessions, terminals }) => {
    const saveForAiTask = createAiTaskSave({ sessions, terminals });
    return {
      id: "host-step",
      title: "Fix the host step",
      noun: "fix",
      tray: "Fixing the host step…",
      routing: "fix",
      repository: true,
      busy: "The host step is being fixed. Finish that first.",
      opening: "Fix the host step.",
      async problem({ vibe64User }) {
        if (vibe64User?.role !== "owner") throw new Error("Only the workspace owner runs the host step.");
        return { key: "host-step", summary: "The host step failed: exit 3.", details: "", facts: {} };
      },
      brief: problem => `${problem.summary}\nReturn kind=complete once it is fixed.`,
      context: () => "",
      steps: ["The AI fixes the host step", "Vibe64 saves the fix", "The host runs its step"],
      check: {
        by: "vibe64",
        label: "Running the host step…",
        output: "",
        async run(context, task) {
          const saved = await saveForAiTask(context, task, await sessions.inspectSessionWork(context.sessionId, {}));
          if (saved.passed !== true) return saved;
          hostRuns.push(task.startedBy.id);
          return { passed: true, message: "Saved, and the host step ran." };
        },
        retry: { limit: 3, display: "Continue fixing the host step.", message: diagnostic => diagnostic }
      },
      done: "The host step ran."
    };
  };
}

test("a host's own kind runs like public's: only the person it allows starts it, and its check saves before the host's step", async () => {
  const hostRuns = [];
  await withFixture(async (f) => {
    const running = f.boot();
    await assert.rejects(f.start(running.aiTasks, { id: "member", role: "member" }, "host-step"), /Only the workspace owner/u);
    const { task } = await f.start(running.aiTasks, OWNER, "host-step");
    assert.equal(task.title, "Fix the host step");
    await f.quiet(running.aiTasks);
    assert.match(f.native.turns[0].message, /The host step failed: exit 3\./u);
    await f.finishTurn(running);
    const saved = await f.task(task.id);
    assert.equal(saved.phase, "done");
    assert.equal(saved.message, "Saved, and the host step ran.");
    assert.equal(f.saves.length, 1, "the repair was saved through public's Save");
    assert.deepEqual(f.saves[0].destinationReview, { mode: "github", branch: "main" });
    assert.equal(f.saves[0].aiTaskId, task.id);
    assert.deepEqual(hostRuns, ["owner"], "the host's step ran once, as the person who started the task");
  }, { updateFailure: null, hostKinds: [hostStepKind(hostRuns)] });
  assert.throws(() => createAiTaskKinds({
    databaseTools: {}, hostKinds: [{ id: "save" }], pages: {}, project: {}, sessions: {}, terminals: {}
  }), /AI task kind save is defined twice\./u, "a host can't replace one of public's kinds");
});

const NO_OWNERS = { databaseTools: {}, hostKinds: [], pages: {}, project: {}, sessions: {}, terminals: {} };

test("a kind is proved by Vibe64's check or finished by a person: one that would end Done on the AI's word is refused", () => {
  for (const by of ["agent", "", undefined]) {
    assert.throws(() => createAiTaskKinds({ ...NO_OWNERS, hostKinds: [{ id: "host-unproved", check: { by } }] }),
      /AI task kind host-unproved must be checked by Vibe64 or a person\./u, `check.by ${by}`);
  }
  assert.deepEqual([...new Set(Object.values(createAiTaskKinds(NO_OWNERS)).map(kind => kind.check.by))].sort(), ["person", "vibe64"]);
});

test("public's kinds say which hold the repository: Colleague's requests, a page refresh and an archive fix hold none", () => {
  const kinds = createAiTaskKinds(NO_OWNERS);
  assert.deepEqual(Object.fromEntries(Object.values(kinds).map(kind => [kind.id, kind.repository === true])), {
    update: true,
    save: true,
    "workspace-setup": true,
    "session-archive": false,
    "preview-identity": true,
    "project-setup": true,
    "database-overview": true,
    "page-refresh": false,
    "add-service": true,
    colleague: false,
    "colleague-review": false
  }, "Colleague's requests and an archive fix leave Update, Save and Prepare to the person, as the main chat's AI does");
});

/**
 * A host's kind whose long check says what it is doing: Save names its step once it really saves, then the host's
 * own step reports its name, start and output and runs until `hooks.finish` is resolved.
 * @param {{ finish: PromiseWithResolvers<void>, late: ((update: object) => void) | null }} hooks
 */
function hostProgressKind(hooks) {
  return ({ sessions, terminals }) => {
    const saveForAiTask = createAiTaskSave({ sessions, terminals });
    return {
      ...hostStepKind([])({ sessions, terminals }),
      id: "host-progress",
      check: {
        by: "vibe64",
        label: "Saving and running the host step…",
        output: "",
        async run(context, task) {
          const work = await sessions.inspectSessionWork(context.sessionId, {});
          const saved = await saveForAiTask(context, task, work, { step: "Saving the fix" });
          if (saved.passed !== true) return saved;
          context.progress({ step: "Running the host step", since: "2026-11-12T10:00:00.000Z", output: "Migrating\nMigrated 12 tables" });
          await hooks.finish.promise;
          hooks.late = context.progress;
          return { passed: true, message: "Saved, and the host step ran." };
        },
        retry: { limit: 3, display: "Continue fixing the host step.", message: diagnostic => diagnostic }
      }
    };
  };
}

test("a long check shows the step it is on while it runs, Save's only once it saves, and nothing after it answers", async () => {
  const hooks = { finish: Promise.withResolvers(), late: null };
  await withFixture(async (f) => {
    const running = f.boot();
    const { task } = await f.start(running.aiTasks, OWNER, "host-progress");
    await f.quiet(running.aiTasks);
    const progressOf = async () => (await f.task(task.id)).progress;

    // Save waits for the main chat's AI first: no step shows, only the wait.
    f.server.mainTurn = { active: true, startedAt: "2026-11-12T09:50:00.000Z" };
    await f.finishTurn(running);
    const waiting = await f.task(task.id);
    assert.equal(waiting.waiting, true);
    assert.equal(waiting.progress, null, "a Save that waits never said it was saving");
    assert.equal(f.saves.length, 0);

    // Once the main chat's AI is done, Save names its step while it saves.
    const save = Promise.withResolvers();
    f.server.save = () => save.promise;
    f.server.mainTurn = { active: false };
    const finishing = running.aiTasks.onTurnSettled({ sessionId: SESSION, conversationId: "", failure: null })
      .then(() => f.quiet(running.aiTasks));
    await waitFor(async () => (await progressOf())?.step === "Saving the fix");
    const saving = await f.task(task.id);
    assert.equal(saving.waiting, false, "the check runs again, so its wait is over");
    assert.equal(saving.message, "");
    assert.ok(Number.isFinite(Date.parse(saving.progress.since)), "a step reported without a start starts now");
    assert.equal(saving.progress.output, "");
    // The step is published once its write has finished, so a read can see it a moment before its viewers hear of it.
    await waitFor(() => f.published.some(({ payload }) => payload?.aiTask?.progress?.step === "Saving the fix"),
      "its viewers hear of each step");

    save.resolve({ ok: true });
    await waitFor(async () => (await progressOf())?.step === "Running the host step");
    assert.deepEqual(await progressOf(), {
      step: "Running the host step", since: "2026-11-12T10:00:00.000Z", output: "Migrating\nMigrated 12 tables"
    });
    assert.equal((await running.aiTasks.read(SESSION, { taskId: task.id })).task.progress.step, "Running the host step",
      "a browser reads the step too");

    hooks.finish.resolve();
    await finishing;
    const done = await f.task(task.id);
    assert.equal(done.phase, "done");
    assert.equal(done.progress, null, "the answer ends the step");
    hooks.late({ step: "Too late" });
    // A report's save queues its write on the session's store by promise jobs alone (this fixture's runtime is at
    // hand), so it is queued once one turn of the event loop has passed; the store runs a session's writes first in,
    // first out, so a write queued after it ends after it.
    await new Promise(resolve => setImmediate(resolve));
    await f.store.mutateSession(SESSION, async () => null, { changed: () => false });
    assert.deepEqual(await f.task(task.id), done, "a report after the check answered is never saved");
    running.aiTasks.closeRunner();
  }, { updateFailure: null, hostKinds: [hostProgressKind(hooks)] });
});

test("a completed preparation repair runs preparation on the server as a person's Prepare, and the task ends Done", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks, OWNER, "workspace-setup");
  assert.equal(task.title, "Fix workspace preparation");
  assert.equal(task.problem.summary, "npm ci failed: ERESOLVE could not resolve.");
  await f.quiet(running.aiTasks);
  assert.match(f.native.turns[0].message, /Recent preparation output:\n\$ npm ci/);
  await f.finishTurn(running);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "done");
  assert.equal(saved.message, "Workspace preparation succeeded.");
  assert.equal(f.setups.length, 1);
  assert.equal(f.setups[0].input.aiTaskId, task.id);
  // The person who started the fix prepares as themselves, so a missing connected copy uses their account.
  assert.equal(f.setups[0].input.vibe64User?.id, "owner");
}, { updateFailure: null, setupFailed: setupFailure }));

test("a preparation fix waits for Update's own fix, which prepares the workspace again", () => withFixture(async (f) => {
  const { aiTasks } = f.boot();
  await assert.rejects(f.start(aiTasks, OWNER, "workspace-setup"), error => error.code === "vibe64_ai_task_update_first");
}, { setupFailed: setupFailure }));

test("a completed sign-in repair signs in as that identity on the server, and the task ends Done", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks, OWNER, "preview-identity", { identity: DEVELOPER, error: "Login failed." });
  assert.equal(task.problem.summary, "Preview couldn't sign in as developer.");
  await f.quiet(running.aiTasks);
  assert.match(f.native.turns[0].message, /could not sign in as `developer` \(username: `developer`\)/);
  await f.finishTurn(running);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "done");
  assert.equal(saved.message, "Preview accepts developer now. Choose it again to sign in.");
  assert.deepEqual(f.signIns, [{ identityName: "developer" }]);
}, { updateFailure: null }));

test("a sign-in check with Preview stopped stops at the person, and Check now passes once it runs", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks, OWNER, "preview-identity", { identity: DEVELOPER, error: "Login failed." });
  await f.quiet(running.aiTasks);
  f.server.signIn = async () => ({ ok: false, code: "vibe64_preview_identity_preview_not_ready", error: "Preview is stopped." });
  await f.finishTurn(running);
  const stuck = await f.task(task.id);
  assert.equal(stuck.phase, "needs_you");
  assert.equal(stuck.message, "Preview isn't running. Start it, then Check now.");
  f.server.signIn = async () => ({ ok: true });
  await running.aiTasks.check(SESSION, { taskId: task.id });
  await waitFor(async () => (await f.task(task.id)).phase === "done");
  assert.deepEqual(f.signIns.map(input => input.identityName), ["developer", "developer"]);
  assert.equal(f.native.turns.length, 1, "the AI was not asked again");
}, { updateFailure: null }));

for (const code of ["vibe64_preview_application_identity_unsupported", "vibe64_preview_identity_command_unavailable"]) {
  test(`a sign-in check answering ${code} stops at the person, with nothing sent to the AI`, () => withFixture(async (f) => {
    const running = f.boot();
    const { task } = await f.start(running.aiTasks, OWNER, "preview-identity", { identity: DEVELOPER, error: "Login failed." });
    await f.quiet(running.aiTasks);
    f.server.signIn = async () => ({ ok: false, code, error: "This preview has no identity command." });
    await f.finishTurn(running);
    const stuck = await f.task(task.id);
    assert.deepEqual([stuck.phase, stuck.reason, stuck.message],
      ["needs_you", "check_stuck", "This preview can't switch identity. Restart Preview, then Check now."]);
    assert.equal(f.native.turns.length, 1, "the AI was not asked again");
  }, { updateFailure: null }));
}

test("a preparation fix whose preparation is already running waits, and prepares again when a turn ends", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks, OWNER, "workspace-setup");
  await f.quiet(running.aiTasks);
  f.server.setup = async () => ({ ok: false, code: "vibe64_workspace_setup_running", error: "Workspace preparation is already running." });
  await f.finishTurn(running);
  const waiting = await f.task(task.id);
  assert.deepEqual([waiting.phase, waiting.waiting, waiting.message], ["checking", true, "Preparation is already running"]);
  assert.equal(f.native.turns.length, 1, "a running preparation is nothing for the AI to repair");
  f.server.setup = async () => ({ ok: true, workspaceSetup: { status: "succeeded" } });
  await running.aiTasks.onTurnSettled({ sessionId: SESSION, conversationId: "", failure: null });
  await f.quiet(running.aiTasks);
  assert.equal((await f.task(task.id)).phase, "done");
  assert.equal(f.setups.length, 2);
  running.aiTasks.closeRunner();
}, { updateFailure: null, setupFailed: setupFailure }));

test("a project setup repair ends Done once Vibe64's own inspection is ready", () => withFixture(async (f) => {
  f.server.onboarding = async () => onboardingAt("attention", [{ message: "Stack is missing Connected development." }]);
  const running = f.boot();
  const { task } = await f.start(running.aiTasks, OWNER, "project-setup", { mode: "repair" });
  assert.equal(task.title, "Fix project setup");
  assert.equal(task.noun, "fix");
  assert.equal(task.problem.summary, "Stack is missing Connected development.");
  await f.quiet(running.aiTasks);
  assert.match(f.native.turns[0].message, /The opening inspection reports: Stack is missing Connected development\./);
  f.server.onboarding = async () => onboardingAt("ready");
  await f.finishTurn(running);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "done");
  assert.equal(saved.message, "Project setup is ready.");
}, { updateFailure: null }));

test("adopting a project is a task named for the request, and setup waiting for Update refuses a repair", () => withFixture(async (f) => {
  f.server.onboarding = async () => onboardingAt("adoption");
  const running = f.boot();
  const { task } = await f.start(running.aiTasks, OWNER, "project-setup", { mode: "adopt", purpose: "An invoice tool." });
  assert.deepEqual([task.title, task.noun], ["Set up this project", "task"]);
  await f.quiet(running.aiTasks);
  assert.match(f.native.turns[0].message, /What this project is and what I want to run: An invoice tool\./);
  await running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER });
  await f.quiet(running.aiTasks);
  f.server.onboarding = async () => ({ ...onboardingAt("attention"), updateFirst: { message: "Update first." } });
  await assert.rejects(f.start(running.aiTasks, OWNER, "project-setup", { mode: "repair" }),
    error => error.code === "vibe64_ai_task_update_first");
}, { updateFailure: null }));

test("setup that can't be read is repaired, and only a repair is offered for it", () => withFixture(async (f) => {
  f.server.onboarding = async () => ({ ok: false, code: "vibe64_onboarding_failed", error: "genesis/stack.md could not be parsed." });
  const running = f.boot();
  await assert.rejects(f.start(running.aiTasks, OWNER, "project-setup", { mode: "inspect" }),
    error => error.code === "vibe64_ai_task_no_problem");
  const { task } = await f.start(running.aiTasks, OWNER, "project-setup", { mode: "repair" });
  assert.equal(task.problem.summary, "genesis/stack.md could not be parsed.");
  await f.quiet(running.aiTasks);
  assert.match(f.native.turns[0].message, /The opening inspection reports: genesis\/stack\.md could not be parsed\./);
}, { updateFailure: null }));

test("creating the Data overview is Done once Vibe64 reads it back valid with every table reviewed", () => withFixture(async (f) => {
  f.server.overview = async () => overviewRead({ present: false });
  const running = f.boot();
  const { task } = await f.start(running.aiTasks, OWNER, "database-overview", { abstraction: "high", scope: "all" });
  assert.deepEqual([task.title, task.noun], ["Create the data overview", "task"]);
  assert.equal(task.problem.summary, "Regenerate the data overview: Very abstract.");
  await f.quiet(running.aiTasks);
  assert.match(f.native.turns[0].message, /Selected abstraction: Very abstract \(high\)/);
  f.server.overview = async () => overviewRead({ unreviewed: ["orders"] });
  await f.finishTurn(running);
  assert.equal((await f.task(task.id)).attempt, 2);
  assert.match(f.native.turns[1].message, /Tables not yet reviewed: orders\./);
  f.server.overview = async () => overviewRead();
  await f.finishTurn(running);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "done");
  assert.equal(saved.message, "The data overview is valid.");
}, { updateFailure: null }));

test("an ungrouped review names its tables, and a database that can't be read stops at needs you", () => withFixture(async (f) => {
  const running = f.boot();
  await assert.rejects(f.start(running.aiTasks, OWNER, "database-overview", { scope: "ungrouped", tables: [] }),
    error => error.code === "vibe64_ai_task_no_problem");
  const { task } = await f.start(running.aiTasks, OWNER, "database-overview", { scope: "ungrouped", tables: ["public.orders"] });
  assert.equal(task.title, "Review the data overview");
  await f.quiet(running.aiTasks);
  assert.match(f.native.turns[0].message, /Review only these currently ungrouped tables: \["orders"\]/);
  f.server.overview = async () => ({ ok: false, code: "vibe64_session_database_unavailable", error: "The database is not running." });
  await f.finishTurn(running);
  const saved = await f.task(task.id);
  assert.deepEqual([saved.phase, saved.reason], ["needs_you", "check_stuck"]);
  assert.equal(f.native.turns.length, 1);
}, { updateFailure: null }));

test("a failed check goes back to the same conversation as a recorded message, and passes on the next try", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  f.server.update = async () => conflictResult();
  await f.finishTurn(running);
  const retried = await f.task(task.id);
  assert.equal(retried.phase, "working");
  assert.equal(retried.attempt, 2);
  assert.equal(f.native.turns.length, 2);
  assert.equal(f.native.conversations, 1, "the same conversation");
  assert.match(f.native.turns[1].message, /Latest Update diagnostic:\n1 files need review\./);
  assert.ok(retried.log.some(entry => entry.text === "Update still has conflicts in 1 file. Sent back to the AI."));
  f.server.update = async () => ({ ok: true });
  await f.finishTurn(running);
  assert.equal((await f.task(task.id)).phase, "done");
  assert.equal(f.updates[1].reviewedConflictId, "review-2", "the next check repairs the review the failure produced");
}));

test("the same failure twice stops at the person, with nothing sent", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  f.server.update = async () => conflictResult("review-2");
  await f.finishTurn(running);
  await f.finishTurn(running);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "needs_you");
  assert.equal(saved.reason, "check_stuck");
  assert.equal(saved.message, "Update still has conflicts in 1 file.");
  assert.equal(f.native.turns.length, 2);
}));

test("three tries use up the AI's attempts", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  let review = 1;
  f.server.update = async () => conflictResult(`review-${++review}`);
  await f.finishTurn(running);
  await f.finishTurn(running);
  await f.finishTurn(running);
  const saved = await f.task(task.id);
  assert.equal(saved.reason, "check_stuck");
  assert.equal(saved.attempt, 3);
  assert.equal(f.native.turns.length, 3);
}));

test("a failed check waits for an unsent draft instead of talking over it", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  await f.store.writeSessionConversation(SESSION, task.id, { draft: "Keep the newer lodash." });
  f.server.update = async () => conflictResult();
  await f.finishTurn(running);
  const saved = await f.task(task.id);
  assert.equal(saved.reason, "draft_waiting");
  assert.equal(f.native.turns.length, 1);
}));

test("a failure that is not the AI's to repair stops at the person", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  f.server.update = async () => ({ ok: false, code: "vibe64_session_update_verification_failed", error: "The worktree changed." });
  await f.finishTurn(running);
  const saved = await f.task(task.id);
  assert.equal(saved.reason, "check_stuck");
  assert.equal(saved.message, "Update still needs attention: The worktree changed.");
}));

for (const [kind, reason] of [["question", "question"], ["cannot", "ai_stuck"]]) {
  test(`a turn that reports ${kind} waits for the person`, () => withFixture(async (f) => {
    const running = f.boot();
    const { task } = await f.start(running.aiTasks);
    await f.quiet(running.aiTasks);
    await f.finishTurn(running, { kind, message: "Which one should stay?", report: "" });
    const saved = await f.task(task.id);
    assert.equal(saved.reason, reason);
    assert.equal(saved.message, "Which one should stay?");
    assert.equal(f.updates.length, 0);
  }));
}

test("a turn with free text is not trusted as finished", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  Object.assign(f.native, { status: "completed", text: "I think that's it." });
  await running.conversations.afterTemporaryTurn(SESSION, { conversationId: "native", temporaryRun: { active: false, state: "completed" } });
  await f.quiet(running.aiTasks);
  assert.equal((await f.task(task.id)).reason, "no_result");
  assert.equal(f.updates.length, 0);
}));

test("a person's reply in needs_you sends the task back to work with fresh tries", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  await f.finishTurn(running, { kind: "question", message: "Which one?", report: "" });
  await running.conversations.startTemporaryConversationTurn(SESSION, {
    conversationId: task.id, messageId: "person-1", message: "Keep the newer one.", vibe64User: OWNER
  }, { vibe64User: OWNER });
  await f.quiet(running.aiTasks);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "working");
  assert.equal(saved.turnMessageId, "person-1");
  assert.match(f.native.turns[1].message, /User message:\n[\s\S]*Keep the newer one\.$/);
  assert.deepEqual(saved.retryKeys, []);
  await f.finishTurn(running);
  assert.equal((await f.task(task.id)).phase, "done");
}));

test("a message during a check is refused, and nothing reaches the AI", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  let release;
  f.server.update = () => new Promise((resolve) => { release = resolve; });
  const finishing = f.finishTurn(running);
  await waitFor(async () => (await f.task(task.id)).phase === "checking" && Boolean(release));
  await assert.rejects(running.conversations.startTemporaryConversationTurn(SESSION, {
    conversationId: task.id, messageId: "person-1", message: "Wait", vibe64User: OWNER
  }, { vibe64User: OWNER }), /finish checking/);
  release({ ok: true });
  await finishing;
  assert.equal(f.native.turns.length, 1);
}));

test("a message while a task is cancelling, or after it ended, is refused saying so, and nothing reaches the AI", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  const send = (conversations, messageId) => conversations.startTemporaryConversationTurn(SESSION, {
    conversationId: task.id, messageId, message: "One more thing.", vibe64User: OWNER
  }, { vibe64User: OWNER });
  // A closed runner leaves the Cancel recorded and not yet settled; the AI's turn has ended meanwhile, so a message
  // would start a turn of its own.
  running.aiTasks.closeRunner();
  Object.assign(f.native, { status: "completed", text: "" });
  await running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER });
  assert.equal((await f.task(task.id)).phase, "cancelling");
  await assert.rejects(send(running.conversations, "person-1"), error => error.code === "vibe64_ai_task_not_listening" &&
    error.message === "This task is being cancelled, so it takes no more messages.");
  const restarted = f.boot();
  await f.quiet(restarted.aiTasks);
  assert.equal((await f.task(task.id)).phase, "not_done");
  await assert.rejects(send(restarted.conversations, "person-2"), error => error.code === "vibe64_ai_task_not_listening" &&
    error.message === "This task has ended, so it takes no more messages.");
  assert.equal(f.native.turns.length, 1);
}));

test("Stop in the chat ends the turn and leaves the task for the person", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  await running.conversations.stopTemporaryConversation(SESSION, { conversationId: task.id });
  await f.quiet(running.aiTasks);
  assert.equal((await f.task(task.id)).reason, "stopped");
}));

test("Continue sends one recorded message and goes back to work", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  await running.conversations.stopTemporaryConversation(SESSION, { conversationId: task.id });
  await f.quiet(running.aiTasks);
  await running.aiTasks.continueTask(SESSION, { taskId: task.id });
  await f.quiet(running.aiTasks);
  assert.equal((await f.task(task.id)).phase, "working");
  assert.equal(f.native.turns.length, 2);
  assert.equal(f.native.turns[1].message.endsWith("Continue working on this task from where you stopped."), true);
}));

test("a send the AI refuses is an event, never a log line", () => withFixture(async (f) => {
  f.native.startError = Object.assign(new Error("Your Claude account needs signing in again."), { delivery: "not-sent" });
  const { aiTasks } = f.boot();
  const { task } = await f.start(aiTasks);
  await f.quiet(aiTasks);
  const saved = await f.task(task.id);
  assert.equal(saved.reason, "ai_unavailable");
  assert.equal(saved.message, "Your Claude account needs signing in again.");
  assert.equal(saved.pending, null);
}));

// Only a failure a person fixes in AI setup is the account's; an engine's error that merely names the model is the AI's.
for (const [error, reason] of [
  ["The model is overloaded, try again later.", "turn_failed"],
  ["The model's maximum context length was exceeded.", "turn_failed"],
  ["The model `main-model` does not exist or you do not have access to it.", "ai_unavailable"],
  // The engines' own words for a model this account can't have.
  ["The 'gpt-5-codex' model is not supported when using Codex with a ChatGPT account.", "ai_unavailable"],
  ["There's an issue with the selected model (claude-x). It may not exist or you may not have access to it.", "ai_unavailable"],
  ["The model gpt-x is not available", "ai_unavailable"]
]) {
  test(`a send refused with "${error}" stops at needs_you(${reason})`, () => withFixture(async (f) => {
    f.native.startError = Object.assign(new Error(error), { delivery: "not-sent" });
    const { aiTasks } = f.boot();
    const { task } = await f.start(aiTasks);
    await f.quiet(aiTasks);
    const saved = await f.task(task.id);
    assert.deepEqual([saved.phase, saved.reason, saved.message], ["needs_you", reason, error]);
  }));
}

// AI tasks never react to an AI account change themselves: a change acts on the engine's own runtime
// (invalidateAgentRuntimes), which this fixture's AI stands in for. What a page's read of the task list does is wake
// the runner, and that wake leaves a working task's turn alone.
test("a wake while a task works (a page reading the task list) neither stops nor sends its turn again", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  await running.aiTasks.list(SESSION);
  await f.quiet(running.aiTasks);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "working");
  assert.equal(f.native.stops, 0);
  assert.equal(f.native.turns.length, 1, "the turn is sent once");
}));

// Crash injection: the wrapped call does its work (or not) and then never returns, as if the
// server died there. A new server over the same store and the same AI takes over. `crashes` gets
// each call that died, so a test waits for its server to reach the crash.
const crashingSend = ({ after, crashes = [] }) => terminals => ({ ...terminals,
  async startTemporaryConversationTurn(...args) {
    if (after) await terminals.startTemporaryConversationTurn(...args);
    crashes.push(args);
    return never();
  } });

test("crash in starting, before the send: the restart sends the same message once", () => withFixture(async (f) => {
  const crashes = [];
  const crashed = f.boot({ terminalsWrap: crashingSend({ after: false, crashes }) });
  const { task } = await f.start(crashed.aiTasks);
  await waitFor(() => crashes.length === 1, "the server dies at its send");
  assert.equal(f.native.turns.length, 0);
  const saved = await f.task(task.id);
  const restarted = f.boot();
  await f.quiet(restarted.aiTasks);
  assert.equal(f.native.turns.length, 1);
  assert.equal(f.native.turns[0].id, saved.pending.id);
  assert.equal((await f.task(task.id)).phase, "working");
}));

test("crash in starting, after the send: the restart does not send it twice", () => withFixture(async (f) => {
  const crashed = f.boot({ terminalsWrap: crashingSend({ after: true }) });
  const { task } = await f.start(crashed.aiTasks);
  await waitFor(() => f.native.turns.length === 1);
  const restarted = f.boot();
  await f.quiet(restarted.aiTasks);
  assert.equal(f.native.turns.length, 1);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "working");
  assert.equal(saved.pending, null);
}));

test("crash in working, and the turn finished meanwhile: the restart recovers it and runs the check", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  running.aiTasks.closeRunner();
  Object.assign(f.native, { status: "completed", text: JSON.stringify({ kind: "complete", message: "Done.", report: "Merged." }) });
  const restarted = f.boot();
  await f.quiet(restarted.aiTasks);
  await f.quiet(restarted.aiTasks);
  assert.equal((await f.task(task.id)).phase, "done");
  assert.equal(f.updates.length, 1);
  assert.equal(f.native.turns.length, 1);
}));

// After the task's context and role instructions, the note leads the request itself.
const NOTE = /\n\n\[Vibe64 note: your previous turn was interrupted\. [^\n]*\]\n\nContinue working on this task from where you stopped\.$/u;

test("crash in working, and the turn is lost: the AI continues with Vibe64's note; lost a third time in a row, it stops at needs_you", () => withFixture(async (f) => {
  let running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  const entries = async () => (await f.store.readConversationLog({ sessionId: SESSION, conversationId: task.id }))
    .filter(turn => turn.metadata?.vibe64TurnInterruption).map(turn => turn.metadata.vibe64TurnInterruption.outcome);
  // The server dies with the turn lost, at once again after each resume (no planned stop is recorded).
  for (let crash = 1; crash <= 2; crash += 1) {
    running.aiTasks.closeRunner();
    Object.assign(f.native, { status: "interrupted", text: "" });
    running = f.boot();
    await f.quiet(running.aiTasks);
    const saved = await f.task(task.id);
    assert.equal(saved.phase, "working", `crash ${crash}`);
    assert.equal(saved.interruptions.length, crash);
    assert.equal(f.native.turns.length, crash + 1, "the AI continues once, by itself");
    assert.match(f.native.turns.at(-1).message, NOTE);
    await f.quiet(running.aiTasks);
    assert.equal(f.native.turns.length, crash + 1, "nothing is sent twice");
  }
  assert.deepEqual(await entries(), ["resumed", "resumed"], "its chat says so in red, once each");
  // Lost a third time in a row: the person chooses Continue.
  running.aiTasks.closeRunner();
  Object.assign(f.native, { status: "interrupted", text: "" });
  const again = f.boot();
  await f.quiet(again.aiTasks);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "needs_you");
  assert.equal(saved.reason, "interrupted");
  assert.equal(saved.message, "Stopped: Vibe64 stopped unexpectedly three times in a row while it ran. Choose Continue to try again.");
  assert.equal(f.native.turns.length, 3);
  assert.deepEqual(await entries(), ["resumed", "resumed", "loop"]);
  await again.aiTasks.continueTask(SESSION, { taskId: task.id });
  await f.quiet(again.aiTasks);
  assert.equal(f.native.turns.length, 4);
}));

test("restarts in order while the AI works: the task carries on through each, however soon, told in one informational line", () => withFixture(async (f) => {
  const runs = path.join(f.root, "system");
  const base = Date.now() - 60_000;
  const runAt = async index => {
    const run = createServerRun({ systemRoot: runs, now: () => base + index * 1000 });
    await run.started;
    return run;
  };
  let run = await runAt(0);
  let running = f.boot({ serverRun: run });
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  // A release, its rollback and a machine restart, each a stop in order moments after the last.
  for (let restart = 1; restart <= 3; restart += 1) {
    running.aiTasks.closeRunner();
    await run.recordPlannedStop("server-shutdown");
    Object.assign(f.native, { status: "interrupted", text: "" });
    run = await runAt(restart);
    running = f.boot({ serverRun: run });
    await f.quiet(running.aiTasks);
    const saved = await f.task(task.id);
    assert.equal(saved.phase, "working", `restart ${restart}: ${saved.message}`);
    assert.equal(f.native.turns.length, restart + 1, "the AI continues once, by itself");
  }
  const lines = (await f.store.readConversationLog({ sessionId: SESSION, conversationId: task.id }))
    .filter(turn => turn.metadata?.vibe64TurnInterruption).map(turn => turn.system.text.replace(/\d\d:\d\d/u, "HH:MM"));
  assert.deepEqual(lines, Array(3).fill("Vibe64 was restarted at HH:MM UTC; this turn carried on."));
}));

/** Holds the next read of a task's turn until `hold.release`, and resolves `hold.reached` once it is held. */
const heldTurnRead = hold => terminals => ({ ...terminals,
  async readConversationTurn(...args) {
    if (hold.armed) {
      hold.armed = false;
      hold.reached.resolve();
      await hold.release.promise;
    }
    return terminals.readConversationTurn(...args);
  } });

test("a restart during a read of the turn: the old server saves nothing, and the next one reads the turn as lost and continues it once", () => withFixture(async (f) => {
  const hold = { armed: false, reached: Promise.withResolvers(), release: Promise.withResolvers() };
  const running = f.boot({ terminalsWrap: heldTurnRead(hold) });
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  assert.equal((await f.task(task.id)).phase, "working");
  hold.armed = true;
  const reading = f.quiet(running.aiTasks);
  await hold.reached.promise;
  running.aiTasks.closeRunner();
  Object.assign(f.native, { status: "interrupted", text: "" });
  hold.release.resolve();
  await reading;
  assert.equal((await f.task(task.id)).phase, "working", "the closed server saved nothing");
  const restarted = f.boot();
  await f.quiet(restarted.aiTasks);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "working");
  assert.ok(saved.interruptions?.at(-1)?.resumedAt, "Vibe64 records that it continued the turn");
  assert.equal(f.native.turns.length, 2);
  assert.match(f.native.turns[1].message, NOTE);
}));

test("a restart whose first read of the turn finds the chat busy still reads the interrupted turn as lost and continues it once", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  running.aiTasks.closeRunner();
  Object.assign(f.native, { status: "interrupted", text: "" });
  let busyReads = 1;
  const restarted = f.boot({ terminalsWrap: terminals => ({ ...terminals,
    async readConversationTurn(...args) {
      if (busyReads > 0) {
        busyReads -= 1;
        return { code: "vibe64_agent_write_mode_busy" };
      }
      return terminals.readConversationTurn(...args);
    } }) });
  try {
    await f.quiet(restarted.aiTasks);
    assert.equal((await f.task(task.id)).phase, "working", "a busy read decides nothing");
    assert.equal(f.native.turns.length, 1);
    await f.quiet(restarted.aiTasks);
    const saved = await f.task(task.id);
    assert.equal(saved.phase, "working");
    assert.ok(saved.interruptions?.at(-1)?.resumedAt, "Vibe64 records that it continued the turn");
    assert.equal(f.native.turns.length, 2);
    assert.match(f.native.turns[1].message, NOTE);
  } finally {
    restarted.aiTasks.closeRunner();
  }
}));

test("crash in working while the turn still runs: the task keeps waiting for it", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  running.aiTasks.closeRunner();
  const restarted = f.boot();
  await f.quiet(restarted.aiTasks);
  assert.equal((await f.task(task.id)).phase, "working");
  await f.finishTurn(restarted);
  assert.equal((await f.task(task.id)).phase, "done");
}));

test("crash in checking: the restart runs the same check with the same request id", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  f.server.update = never;
  void f.finishTurn(running);
  await waitFor(() => f.updates.length === 1);
  running.aiTasks.closeRunner();
  f.server.update = async () => ({ ok: true });
  const restarted = f.boot();
  await f.quiet(restarted.aiTasks);
  assert.equal((await f.task(task.id)).phase, "done");
  assert.equal(f.updates.length, 2);
  assert.equal(f.updates[1].requestId, f.updates[0].requestId);
}));

test("crash in checking and no answer after the restart: Vibe64 says it couldn't confirm", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  f.server.update = never;
  void f.finishTurn(running);
  await waitFor(() => f.updates.length === 1);
  running.aiTasks.closeRunner();
  f.server.update = async () => { throw new Error("The lock could not be read."); };
  const restarted = f.boot();
  await f.quiet(restarted.aiTasks);
  const saved = await f.task(task.id);
  assert.equal(saved.reason, "unconfirmed");
  assert.equal(saved.message, "Vibe64 couldn't confirm the result");
}));

test("a check that could not answer says why when the reason is worded for a person, and hides any other error", async () => {
  for (const [thrown, expected] of [
    [new AppError(409, "The session's Stack could not be read.", { code: "vibe64_stack_unreadable" }), "The session's Stack could not be read."],
    [new Error("ENOENT: no such file /srv/state/stack.md"), "Vibe64 couldn't confirm the result"]
  ]) {
    await withFixture(async (f) => {
      const running = f.boot();
      const { task } = await f.start(running.aiTasks);
      await f.quiet(running.aiTasks);
      f.server.update = async () => { throw thrown; };
      await f.finishTurn(running);
      await f.quiet(running.aiTasks);
      const saved = await f.task(task.id);
      assert.equal(saved.reason, "unconfirmed");
      assert.equal(saved.message, expected);
    });
  }
});

test("crash right after a failed check is saved, before its retry is sent: the retry is not lost", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  running.aiTasks.closeRunner();
  // The server that recorded the failure dies at its send.
  const crashes = [];
  const crashed = f.boot({ terminalsWrap: crashingSend({ after: false, crashes }) });
  f.server.update = async () => conflictResult();
  void f.finishTurn(crashed);
  await waitFor(async () => (await f.task(task.id)).attempt === 2);
  await waitFor(() => crashes.length === 1, "the server dies at the retry's send");
  assert.equal(f.native.turns.length, 1, "the retry has not gone out");
  const owed = (await f.task(task.id)).pending;
  assert.equal(owed.effect, "send");
  crashed.aiTasks.closeRunner();
  const restarted = f.boot();
  await f.quiet(restarted.aiTasks);
  assert.equal(f.native.turns.length, 2);
  assert.equal(f.native.turns[1].id, owed.id);
  assert.equal(f.native.conversations, 1);
  assert.equal((await f.task(task.id)).phase, "working");
}));

test("crash right after the retry went out: it is not sent again", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  running.aiTasks.closeRunner();
  const crashed = f.boot({ terminalsWrap: crashingSend({ after: true }) });
  f.server.update = async () => conflictResult();
  void f.finishTurn(crashed);
  await waitFor(() => f.native.turns.length === 2);
  crashed.aiTasks.closeRunner();
  const restarted = f.boot();
  await f.quiet(restarted.aiTasks);
  assert.equal(f.native.turns.length, 2);
  assert.equal((await f.task(task.id)).pending, null);
}));

test("Cancel answers at once during a check that cannot be stopped, and the check's failure ends it Not done", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.press(running.aiTasks, OWNER, "save");
  await f.quiet(running.aiTasks);
  let release;
  f.server.save = () => new Promise((resolve) => { release = resolve; });
  const finishing = f.finishTurn(running);
  await waitFor(() => Boolean(release));
  const answer = await running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER });
  assert.equal(answer.task.phase, "cancelling");
  assert.equal(answer.task.check.unstoppable, "Save can't be interrupted. The fix ends as soon as this run finishes.");
  assert.equal("signal" in f.saves[0], false, "Save is never handed a stop");
  release({ ok: false, code: "vibe64_session_save_git_failed", error: "The pre-commit hook failed." });
  await finishing;
  await f.quiet(running.aiTasks);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "not_done");
  assert.equal(saved.reason, "cancelled");
  assert.equal(f.native.turns.length, 1, "nothing goes back to the AI");
  assert.equal(f.native.stops, 0, "a running check is never interrupted");
}, { updateFailure: null, saveFailed: saveFailure }));

/** A fake run that answers only once its stop is used, as a stopped Update or preparation does. */
function stoppedRun(answer) {
  return input => new Promise((resolve) => {
    input.signal.addEventListener("abort", () => resolve(answer), { once: true });
  });
}

const UPDATE_CANCELLED = { ok: false, code: "vibe64_session_update_cancelled", error: "Update was cancelled before it changed this session." };

test("Cancel stops the Update run a fix started, and the task ends Not done once Update answers", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  f.server.update = stoppedRun(UPDATE_CANCELLED);
  const finishing = f.finishTurn(running);
  await waitFor(() => f.updates.length === 1);
  assert.equal(f.updates[0].signal.aborted, false);
  const answer = await running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER });
  assert.equal(answer.task.phase, "cancelling");
  assert.equal(answer.task.check.unstoppable, "", "the window says nothing about waiting for a run that stops");
  assert.equal(f.updates[0].signal.aborted, true, "the write that records Cancel stops the run");
  await finishing;
  await f.quiet(running.aiTasks);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "not_done");
  assert.equal(saved.reason, "cancelled");
  assert.equal(f.updates.length, 1, "a cancelled Update is not run again");
  assert.equal(f.native.turns.length, 1, "nothing goes back to the AI");
}));

test("Cancel stops the preparation a fix started, and the task ends Not done once preparation answers", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks, OWNER, "workspace-setup");
  await f.quiet(running.aiTasks);
  f.server.setup = stoppedRun({ ok: true, workspaceSetup: { status: "failed",
    diagnostic: "Workspace preparation was cancelled. Prepare workspace runs every step again." } });
  const finishing = f.finishTurn(running);
  await waitFor(() => f.setups.length === 1);
  const answer = await running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER });
  assert.equal(answer.task.phase, "cancelling");
  assert.equal(f.setups[0].input.signal.aborted, true);
  await finishing;
  await f.quiet(running.aiTasks);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "not_done");
  assert.equal(saved.reason, "cancelled");
  assert.equal(f.setups.length, 1);
}, { updateFailure: null, setupFailed: setupFailure }));

test("a Cancel saved after the runner read a check it owes, before the check runs, still stops it", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  f.server.update = async input => (input.signal.aborted ? UPDATE_CANCELLED : { ok: true });
  // The runner's read of what tasks owe returns before a Cancel is saved, and acts on what it read.
  const store = f.runtime.store;
  let cancelled = false;
  f.runtime.store = { ...store, async listSessionConversations(sessionId) {
    const records = await store.listSessionConversations(sessionId);
    if (!cancelled && records.some(record => record.task?.pending?.effect === "check")) {
      cancelled = true;
      await running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER });
    }
    return records;
  } };
  await f.finishTurn(running);
  await f.quiet(running.aiTasks);
  assert.equal(cancelled, true);
  assert.equal(f.updates.length, 1, "the runner ran the check it read");
  assert.equal(f.updates[0].signal.aborted, true, "the check started already stopped");
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "not_done");
  assert.equal(saved.reason, "cancelled");
}));

test("Cancel during a check that then passes ends Done, and says so", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  let release;
  f.server.update = () => new Promise((resolve) => { release = resolve; });
  const finishing = f.finishTurn(running);
  await waitFor(() => Boolean(release));
  await running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER });
  release({ ok: true });
  await finishing;
  await f.quiet(running.aiTasks);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "done");
  assert.equal(saved.message, "This finished before the cancel took effect.");
}));

test("Cancel during a turn stops it and ends Not done, and repeating Cancel is harmless", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  const answer = await running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER });
  assert.equal(answer.task.phase, "cancelling");
  await running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER });
  await f.quiet(running.aiTasks);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "not_done");
  assert.equal(f.native.stops, 1);
  assert.equal(saved.endedBy.id, "owner");
}));

test("a task's start, each Cancel and its Close are in the session's timeline, with who asked", () => withFixture(async (f) => {
  const running = f.boot();
  // As the person's own requests run: in the project's request context.
  const asked = (operation) => runWithProjectRequestContext({ projectRuntimeRoot: f.runtime.stateRoot, slug: "alpha", vibe64User: OWNER }, operation);
  const { task } = await asked(() => f.start(running.aiTasks));
  await f.quiet(running.aiTasks);
  await asked(() => running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER }));
  await f.quiet(running.aiTasks);
  await asked(() => running.aiTasks.close(SESSION, { taskId: task.id, vibe64User: OWNER }));
  await flushSessionTimeline();
  const events = await readSessionTimeline(f.runtime.stateRoot, SESSION, { kinds: new Set(["conversation", "turn"]) });
  assert.deepEqual(events.map(({ kind, event, chat, conversation, by, operation }) => [kind, event, chat, conversation, by, operation]), [
    ["conversation", "task-started", "ai-task", task.id, "owner", "update"],
    ["turn", "cancel-requested", "ai-task", task.id, "owner", undefined],
    ["conversation", "task-closed", "ai-task", task.id, "owner", undefined]
  ]);
}));

test("crash in cancelling: the restart finishes cancelling", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  running.aiTasks.closeRunner();
  await running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER });
  assert.equal((await f.task(task.id)).phase, "cancelling");
  const restarted = f.boot();
  await f.quiet(restarted.aiTasks);
  assert.equal((await f.task(task.id)).phase, "not_done");
}));

test("crash in cancelling during a check: the restart ends it Not done without running the check again", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  f.server.update = never;
  void f.finishTurn(running);
  await waitFor(() => f.updates.length === 1);
  await running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER });
  running.aiTasks.closeRunner();
  const restarted = f.boot();
  await f.quiet(restarted.aiTasks);
  assert.equal((await f.task(task.id)).phase, "not_done");
  assert.equal(f.updates.length, 1);
}));

for (const [holder, code, message] of [
  ["another change holds the session", "vibe64_agent_write_mode_busy", "Update waits for another change to this session to finish"],
  ["a long workspace preparation runs", "vibe64_workspace_setup_running", "Update waits for workspace preparation to finish"]
]) {
  test(`Update refused while ${holder} waits, and runs when a turn ends`, () => withFixture(async (f) => {
    const running = f.boot();
    const { task } = await f.start(running.aiTasks);
    await f.quiet(running.aiTasks);
    f.server.update = async () => ({ ok: false, code, error: "busy" });
    await f.finishTurn(running);
    const waiting = await f.task(task.id);
    assert.equal(waiting.phase, "checking");
    assert.equal(waiting.waiting, true);
    assert.equal(waiting.message, message);
    f.server.update = async () => ({ ok: true });
    await running.aiTasks.onTurnSettled({ sessionId: SESSION, conversationId: "", failure: null });
    await f.quiet(running.aiTasks);
    assert.equal((await f.task(task.id)).phase, "done");
    running.aiTasks.closeRunner();
  }));
}

test("one task at a time: the same problem reopens it, another is refused, an ended one is closed by the next", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  assert.equal((await f.start(running.aiTasks)).task.id, task.id, "the same problem reopens the open task");
  await f.store.writeBackgroundTaskEvent(SESSION, "update-session", { patch: { ...conflictFailure, conflictRecovery: { reviewId: "other", conflictPaths: ["c.js"] } } });
  await assert.rejects(f.start(running.aiTasks), error => error.code === "vibe64_ai_task_open" &&
    error.message === "Update is being fixed. Finish that first." && error.details.taskId === task.id);
  await running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER });
  await f.quiet(running.aiTasks);
  const next = await f.start(running.aiTasks);
  assert.notEqual(next.task.id, task.id);
  assert.equal(await f.task(task.id), undefined, "the ended task is closed");
  assert.equal(f.published.some(event => event.payload?.aiTaskClosed?.id === task.id), true);
}));

// The button of a kind whose task has ended (See result) asks the server: the ended task's own problem, or none at all,
// shows that task; a newer problem closes it and starts its fix, as any start does.
test("a press on an ended task's button shows it for its own problem or none, and fixes a newer problem", () => withFixture(async (f) => {
  const running = f.boot();
  const pressEnded = () => running.aiTasks.start(SESSION,
    { kind: "update", input: {}, vibe64User: OWNER, byPerson: true, showEnded: true });
  const { task } = await f.press(running.aiTasks);
  await f.quiet(running.aiTasks);
  await running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER });
  await f.quiet(running.aiTasks);
  assert.equal((await f.task(task.id)).phase, "not_done");
  const shown = await pressEnded();
  assert.deepEqual([shown.task.id, shown.task.phase], [task.id, "not_done"], "its own problem shows the ended task");
  await f.store.writeBackgroundTaskEvent(SESSION, "update-session", { patch: { status: "ready" } });
  assert.equal((await pressEnded()).task.id, task.id, "with no problem now, the ended task shows");
  assert.equal(f.published.some(event => event.payload?.aiTaskClosed), false, "nothing was closed");
  await f.store.writeBackgroundTaskEvent(SESSION, "update-session",
    { patch: { ...conflictFailure, conflictRecovery: { reviewId: "newer", conflictPaths: ["c.js"] } } });
  const next = await pressEnded();
  assert.notEqual(next.task.id, task.id, "a newer problem starts a new fix");
  assert.equal(next.task.problem.summary, "Update found conflicts in 1 file.");
  assert.equal(await f.task(task.id), undefined, "the ended task is closed");
  assert.equal(f.published.some(event => event.payload?.aiTaskClosed?.id === task.id), true);
  assert.equal(aiTaskStartInput.schema.create({ sessionId: SESSION, kind: "update", showEnded: true }).errors.showEnded, undefined);
  await f.quiet(running.aiTasks);
  running.aiTasks.closeRunner();
}));

const WRITE_BUSY = Object.freeze({ ok: false, code: "vibe64_agent_write_mode_busy", error: "This session is being updated. Try again when Update finishes.", retryable: true });

test("a start or Close another change to the session holds up is refused as busy, and tells nobody of a change", () => withFixture(async (f) => {
  let busy = true;
  const running = f.boot({ terminalsWrap: terminals => ({ ...terminals,
    createTemporaryConversation: (...args) => (busy ? WRITE_BUSY : terminals.createTemporaryConversation(...args)),
    deleteTemporaryConversation: (...args) => (busy ? WRITE_BUSY : terminals.deleteTemporaryConversation(...args))
  }) });
  await assert.rejects(f.start(running.aiTasks), error => error.code === "vibe64_agent_write_mode_busy" && error.status === 409 &&
    error.message === WRITE_BUSY.error);
  assert.deepEqual(f.published, [], "a task that was never saved is never shown");
  assert.deepEqual((await running.aiTasks.list(SESSION)).tasks, []);
  busy = false;
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  await running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER });
  await f.quiet(running.aiTasks);
  assert.equal((await f.task(task.id)).phase, "not_done");
  busy = true;
  const told = f.published.length;
  await assert.rejects(running.aiTasks.close(SESSION, { taskId: task.id, vibe64User: OWNER }),
    error => error.code === "vibe64_agent_write_mode_busy" && error.status === 409);
  assert.equal(f.published.length, told, "nobody is told the task closed");
  assert.equal((await f.task(task.id)).phase, "not_done", "the ended task waits for Close");
}));

test("a start closes the ended task first, so one refused as busy at its own write has already closed it", () => withFixture(async (f) => {
  let createBusy = false;
  const running = f.boot({ terminalsWrap: terminals => ({ ...terminals,
    createTemporaryConversation: (...args) => (createBusy ? WRITE_BUSY : terminals.createTemporaryConversation(...args))
  }) });
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  await running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER });
  await f.quiet(running.aiTasks);
  assert.equal((await f.task(task.id)).phase, "not_done");
  createBusy = true;
  await assert.rejects(f.start(running.aiTasks), error => error.code === "vibe64_agent_write_mode_busy" && error.status === 409);
  assert.equal(await f.task(task.id), undefined, "the ended task was closed before the new task's write was refused");
  assert.equal(f.published.some(event => event.payload?.aiTaskClosed?.id === task.id), true, "and its Close was told");
  assert.deepEqual((await running.aiTasks.list(SESSION)).tasks, [], "no new task was saved");
  createBusy = false;
  const retried = await f.start(running.aiTasks);
  assert.notEqual(retried.task.id, task.id, "a retry starts the new task");
  await f.quiet(running.aiTasks);
  running.aiTasks.closeRunner();
}));

test("a named task whose id another chat holds is refused, and the chat stays as it was", () => withFixture(async (f) => {
  const { aiTasks, conversations } = f.boot();
  await conversations.createTemporaryConversation(SESSION, { conversationId: "chat", vibe64User: OWNER });
  await assert.rejects(aiTasks.start(SESSION, { kind: "colleague", input: { message: "Tidy the README." }, taskId: "chat", vibe64User: OWNER }),
    error => error.code === "vibe64_ai_task_id_taken" && error.status === 409);
  assert.equal((await f.store.readSessionConversation(SESSION, "chat")).task, undefined);
  assert.deepEqual(f.published, []);
}, { updateFailure: null }));

test("a task id the store can't keep is refused before anything changes, and the input schema refuses it first", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await running.aiTasks.cancel(SESSION, { taskId: task.id, vibe64User: OWNER });
  await f.quiet(running.aiTasks);
  for (const taskId of ["a/b", "x".repeat(129)]) {
    await assert.rejects(running.aiTasks.start(SESSION, { kind: "colleague", input: { message: "Tidy the README." }, taskId, vibe64User: OWNER }),
      error => error.code === "vibe64_invalid_conversation_id");
    assert.equal((await f.task(task.id)).phase, "not_done", `the ended task is still there after ${taskId.slice(0, 8)}`);
    for (const schema of [aiTaskStartInput, aiTaskInput]) {
      assert.ok(schema.schema.create({ sessionId: SESSION, kind: "colleague", taskId }).errors.taskId, `the schema refuses ${taskId.slice(0, 8)}`);
    }
  }
  assert.equal(aiTaskInput.schema.create({ sessionId: SESSION, taskId: task.id }).errors.taskId, undefined, "a task's own id passes");
}));

test("a kind named like an object's own property is no AI task", () => withFixture(async (f) => {
  const { aiTasks } = f.boot();
  for (const kind of ["constructor", "toString", "hasOwnProperty", "__proto__"]) {
    await assert.rejects(aiTasks.start(SESSION, { kind, vibe64User: OWNER }), error => error.code === "vibe64_ai_task_kind_unknown", kind);
  }
}, { updateFailure: null }));

test("a task can't start without its problem, and Close refuses a task that hasn't ended", () => withFixture(async (f) => {
  const { aiTasks } = f.boot();
  await assert.rejects(f.start(aiTasks), error => error.code === "vibe64_ai_task_no_problem");
  await f.store.writeBackgroundTaskEvent(SESSION, "update-session", { patch: conflictFailure });
  const { task } = await f.start(aiTasks);
  await f.quiet(aiTasks);
  await assert.rejects(aiTasks.close(SESSION, { taskId: task.id, vibe64User: OWNER }), error => error.code === "vibe64_ai_task_running");
  await assert.rejects(aiTasks.start(SESSION, { kind: "nope", vibe64User: OWNER }), error => error.code === "vibe64_ai_task_kind_unknown");
}, { updateFailure: null }));

test("archiving ends an open task before the session goes", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  await running.aiTasks.onSessionArchiving(SESSION);
  const saved = await f.task(task.id);
  assert.equal(saved.phase, "not_done");
  assert.equal(saved.reason, "archived");
}));

// The upgrade that removes old repair chats leaves ordinary archived sessions as they were, so their
// records can still carry the client-writable recovery fields AI tasks removed. Every reader must still
// read such a session, and none may take the old chat for a task. (A chat's snapshot passes its stored
// record through, old fields included; no client reads them any more.)
const OLD_RECOVERY_FIELDS = {
  displayMessage: "Fix Update", completionMessage: "Update finished.", dedupeKey: "update:conflict-1",
  failureMessage: "", nextStepMessage: "Run Update again.", recoveryNotice: "Update found conflicts.",
  recoveryOperation: "update", recoveryConflictId: "conflict-1", recoveryContext: "update", recoveryOutcome: "verified",
  recoveryOutcomeMessage: "Session updated.", recoveryRequestId: "request-1", runConflictId: "conflict-1",
  recoveryAutoPaused: true, recoveryRetryKeys: ["update:conflict-1"]
};

test("an archived session whose old repair chat keeps its recovery fields still reads, and no reader takes it for a task", () => withFixture(async (f) => {
  const { aiTasks, conversations } = f.boot();
  await f.store.writeConversationUserMessage(SESSION, { text: "Main question", messageId: "main" });
  await conversations.createTemporaryConversation(SESSION, {
    conversationId: "old-repair", presentation: { title: "Fix Update", draft: "Leftover draft" }, vibe64User: OWNER
  });
  await f.store.writeSessionConversation(SESSION, "old-repair", OLD_RECOVERY_FIELDS);
  const listed = await conversations.listTemporaryConversations(SESSION);
  assert.deepEqual(listed.conversations.map(chat => [chat.conversationId, chat.title, chat.draft]),
    [["old-repair", "Fix Update", "Leftover draft"]]);
  const oldChat = await conversations.readTemporaryConversation(SESSION, { conversationId: "old-repair" });
  assert.equal(oldChat.ok, true);
  assert.equal(oldChat.conversationId, "old-repair");

  await f.store.writeStatus(SESSION, "archived");
  await f.store.publishSessionArchive(SESSION);
  assert.equal((await f.store.readConversationLog(SESSION))[0].user.text, "Main question");
  const saved = await f.store.readSessionConversation(SESSION, "old-repair");
  assert.equal(saved.recoveryOperation, "update", "the archive is read back as it was saved");
  assert.deepEqual((await f.store.listSessionConversations(SESSION)).map(record => record.conversationId), ["old-repair"]);
  assert.deepEqual((await aiTasks.list(SESSION, { vibe64User: OWNER })).tasks, [], "an old chat is not a task");
  await assert.rejects(aiTasks.read(SESSION, { taskId: "old-repair" }), error => error.code === "vibe64_ai_task_closed");
  // The chat's own reader refuses an archived session, as it refuses any, before it reads the record.
  await assert.rejects(conversations.listTemporaryConversations(SESSION), error => error.code === "vibe64_session_archived");
}));

test("the temporary chat list holds only the person's chats, and a Fix with AI task reads by its id", () => withFixture(async (f) => {
  const { aiTasks, conversations } = f.boot();
  await conversations.createTemporaryConversation(SESSION, { conversationId: "chat", vibe64User: OWNER });
  const { task } = await f.start(aiTasks);
  await f.quiet(aiTasks);
  const ids = result => result.conversations.map(chat => chat.conversationId).sort();
  assert.deepEqual(ids(await conversations.listTemporaryConversations(SESSION)), ["chat"], "the tabs never list a task");
  const read = await conversations.readTemporaryConversation(SESSION, { conversationId: task.id });
  assert.equal(read.conversationId, task.id);
  assert.equal(read.task.kind, "update", "the task's window binds its conversation through this read");
}));

test("Close removes the task with its conversation, and repeating it is harmless", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks);
  await f.quiet(running.aiTasks);
  await f.finishTurn(running);
  await running.aiTasks.close(SESSION, { taskId: task.id, vibe64User: OWNER });
  assert.equal(await f.store.readSessionConversation(SESSION, task.id), null);
  assert.deepEqual(await running.aiTasks.close(SESSION, { taskId: task.id, vibe64User: OWNER }), { ok: true, closed: true });
  assert.deepEqual((await running.aiTasks.list(SESSION)).tasks, []);
}));

test("Colleague's task sends its request unstructured, stops at your turn and ends with Finish", () => withFixture(async (f) => {
  const running = f.boot();
  await assert.rejects(f.start(running.aiTasks, OWNER, "colleague", { message: "  " }), error => error.code === "vibe64_ai_task_message_missing");
  // A person's own request is a temporary chat; no AI task kind runs it.
  await assert.rejects(f.start(running.aiTasks, OWNER, "free", { message: "Tidy the README." }), error => error.code === "vibe64_ai_task_kind_unknown");
  const { task } = await f.start(running.aiTasks, OWNER, "colleague", { message: "Tidy the README.\nKeep the badges." });
  assert.deepEqual([task.title, task.noun, task.problem.summary], ["Colleague task", "task", "Tidy the README."]);
  await f.quiet(running.aiTasks);
  assert.match(f.native.turns[0].message, /Tidy the README\.\nKeep the badges\.$/);
  assert.ok(!f.native.turns[0].schema, "a request asks for no result schema");
  await f.finishTurn(running);
  const waiting = await f.task(task.id);
  assert.deepEqual([waiting.phase, waiting.reason], ["needs_you", "your_turn"]);
  await running.aiTasks.finish(SESSION, { taskId: task.id, vibe64User: OWNER });
  const saved = await f.task(task.id);
  assert.deepEqual([saved.phase, saved.message], ["done", "You finished this task."]);
}, { updateFailure: null }));

test("a request follows the starter's chat mode and copies recent Main messages only when asked", () => withFixture(async (f) => {
  const running = f.boot();
  const { task } = await f.start(running.aiTasks, OWNER, "colleague", {
    message: "Summarise the open issues.", title: "Issue summary", includeRecentChatContext: true, assistantRouting: { mode: "junior" }
  });
  assert.equal(task.title, "Issue summary");
  const record = await f.store.readSessionConversation(SESSION, task.id);
  assert.equal(JSON.parse(record.routingMetadata.assistant_routing).mode, "junior");
  assert.ok(record.recentChatContext);
}, { updateFailure: null }));

test("a Colleague review waits for its first request, a retry finds the same task, and Colleague's message starts it", () => withFixture(async (f) => {
  const running = f.boot();
  const start = () => running.aiTasks.start(SESSION, { kind: "colleague-review", taskId: "review-1", vibe64User: OWNER });
  const { task } = await start();
  assert.equal(task.id, "review-1");
  assert.deepEqual([task.phase, task.reason, task.title], ["needs_you", "your_turn", "Colleague review"]);
  await f.quiet(running.aiTasks);
  assert.equal(f.native.turns.length, 0);
  assert.equal((await start()).task.id, "review-1");
  await assert.rejects(f.start(running.aiTasks, OWNER, "colleague", { message: "Something else." }), error => error.code === "vibe64_ai_task_open");
  await running.conversations.startTemporaryConversationTurn(SESSION, {
    conversationId: "review-1", messageId: "colleague-1", message: "Review the change without editing.", vibe64User: OWNER
  }, { vibe64User: OWNER });
  await f.quiet(running.aiTasks);
  assert.equal((await f.task("review-1")).phase, "working");
  await f.finishTurn(running);
  assert.equal((await f.task("review-1")).reason, "your_turn");
}, { updateFailure: null }));

test("Colleague can list, read, start, cancel, finish and close tasks, and reads only a bounded summary", () => {
  const tools = new Map(createAiTaskActions({ aiTasks: {} }).filter(action => action.extensions.assistant)
    .map(action => [action.id.replace("vibe64.ai-tasks.", ""), action.extensions.assistant]));
  assert.deepEqual([...tools.keys()], ["list", "read", "start", "cancel", "finish", "close"]);
  const task = { id: "t1", kind: "colleague", title: "Colleague task", phase: "done", reason: "", message: "m".repeat(5000),
    report: "r", problem: { key: "secret key", summary: "Tidy", details: "d" }, log: [{ text: "x" }], startedBy: { id: "owner" } };
  const shown = tools.get("read").transformResult({ ok: true, task });
  assert.deepEqual(Object.keys(shown.task), ["id", "kind", "title", "phase", "reason", "summary", "message", "report"]);
  assert.equal(shown.task.message.length, 2000);
  assert.equal(tools.get("list").transformResult({ ok: true, tasks: Array(12).fill(task) }).tasks.length, 10);
  assert.match(tools.get("start").description, /one AI task at a time/);
});

/**
 * The records a previous server left, in a store that holds them by session: a conversation's write replaces its
 * fields, as the session store's does.
 * @param {Array<{ sessionId: string, conversationId: string, task: object }>} left
 */
function leftRecords(left) {
  const records = new Map(left.map(record => [`${record.sessionId}/${record.conversationId}`, { state: "open", ...record }]));
  const store = {
    listSessionConversations: async sessionId => [...records.values()].filter(record => record.sessionId === sessionId),
    readSessionConversation: async (sessionId, id) => records.get(`${sessionId}/${id}`) || null,
    mutateSession: async (_sessionId, change) => change(),
    async writeSessionConversation(sessionId, id, patch) {
      const next = { ...records.get(`${sessionId}/${id}`), ...patch };
      records.set(`${sessionId}/${id}`, next);
      return next;
    }
  };
  const sessionIds = [...new Set(left.map(record => record.sessionId))];
  const runtime = { store, listSessionSummaries: async () => sessionIds.map(sessionId => ({ sessionId })) };
  return { records, project: { createRuntimeWithoutSource: async () => runtime, currentProjectSlug } };
}

test("a restart picks up every open session's task at once: one session's long check never holds back another's", async () => {
  const sent = [];
  const terminals = {
    async startTemporaryConversationTurn(sessionId) { sent.push(sessionId); return { ok: true }; },
    readConversationTurn: async () => null
  };
  const base = hostStepKind([])({ sessions: {}, terminals });
  // Its check is a Save or an Update that takes minutes; here it never answers.
  const kind = { ...base, check: { ...base.check, run: never } };
  const left = id => createAiTask({ kind, problem: { key: id, summary: "The host step failed.", details: "", facts: {} },
    taskInput: {}, startedBy: OWNER, at: "2026-12-23T10:00:00.000Z", sendId: `send-${id}` });
  const { records, project } = leftRecords([
    { sessionId: "checking", conversationId: "t1",
      task: { ...left("t1"), phase: "checking", pending: { effect: "check", id: "check-1", reviewedConflictId: "", retryAi: false } } },
    { sessionId: "sending", conversationId: "t2", task: left("t2") }
  ]);
  const aiTasks = createAiTasksService({ databaseTools: {}, hostKinds: [kind], logger: silentLogger, pages: {}, project,
    publishSessionChanged: async () => {}, sessions: {}, terminals });
  try {
    void aiTasks.resumeInterruptedTasks();
    await waitFor(() => sent.includes("sending"), "The second session's task waited for the first session's check to end.");
    await waitFor(() => records.get("sending/t2").task.phase === "working", "The second session's task never went back to work.");
    assert.equal(records.get("checking/t1").task.phase, "checking", "the first session's check still runs");
  } finally {
    aiTasks.closeRunner();
  }
});

test("a boot whose pickup fails says so in the log, and leaves no rejection unhandled", async () => {
  const warnings = [];
  const logger = { debug() {}, info() {}, error() {}, warn: (fields, message) => warnings.push({ fields, message }) };
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    // What a boot can meet: the project's state or its open sessions can't be read.
    const failure = Object.assign(new Error("The project's sessions can't be read."), { code: "EACCES" });
    const project = { targetRoot: "/projects/shop", currentProjectSlug: () => "shop", runInProjectContext: (_slug, operation) => operation() };
    Vibe64AiTasksFeature.boot({ logger, project }, { outputs: { aiTasks: { resumeInterruptedTasks: async () => { throw failure; } } } });
    await waitFor(() => warnings.length === 1, "The failed pickup was never logged.");
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(unhandled, []);
    assert.equal(warnings[0].fields.event, "vibe64.ai_tasks.resume_failed");
    assert.equal(warnings[0].fields.code, "EACCES");
    assert.match(warnings[0].message, /next read/u);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

// A wait lasts until its condition holds, however slow a busy host makes the store's writes and the runner's wakes:
// the test's own time limit bounds it, never a count of polls. A test's end (its limit included) ends the waits it
// left, each failing with what it waited for.
const waits = new Set();
afterEach(() => {
  for (const wait of waits) wait.abort();
  waits.clear();
});

async function waitFor(condition, message = "The condition never held.") {
  const wait = new AbortController();
  waits.add(wait);
  try {
    while (!wait.signal.aborted) {
      if (await condition()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  } finally {
    waits.delete(wait);
  }
  assert.fail(`${message} (still waiting when the test ended)`);
}
