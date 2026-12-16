import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";

import {
  canonicalRepositoryInitializeScript,
  canonicalRepositoryInstallRefScript
} from "../../packages/vibe64-execution/src/server/repositoryStorage.js";
import { runVibe64AgentWriteExclusive } from "../../packages/vibe64-runtime/src/server/agentWriteLock.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { createSessionRepositoryUpdates } from "../../packages/vibe64-sessions/src/server/sessionRepositoryUpdates.js";
import { sessionSaveInputValidator } from "../../packages/vibe64-sessions/src/server/inputSchemas.js";
import { createSessionWork } from "../../packages/vibe64-sessions/src/server/sessionWork.js";
import { createSessionWorkOperations } from "../../packages/vibe64-sessions/src/server/sessionWorkOperations.js";
import { createSessionWorkRecovery } from "../../packages/vibe64-sessions/src/server/sessionWorkRecovery.js";
import { createMainChatNote, MAIN_CHAT_NOTE_METADATA_KEY } from "../../packages/vibe64-terminals/src/server/mainChatNote.js";
import { createServiceCommandServices } from "../../packages/vibe64-terminals/src/server/serviceCommandServices.js";
import { createServiceHostSlots } from "../../packages/vibe64-terminals/src/server/serviceHostSlots.js";
import { createServiceSessionAccess } from "../../packages/vibe64-terminals/src/server/serviceSessionAccess.js";
import { createServiceSessionWork } from "../../packages/vibe64-terminals/src/server/serviceSessionWork.js";
import { createServiceSessionWorkInspection } from "../../packages/vibe64-terminals/src/server/serviceSessionWorkInspection.js";
import { createServiceState } from "../../packages/vibe64-terminals/src/server/serviceState.js";
import { createSessionSource } from "../../packages/vibe64-terminals/src/server/sessionSource.js";
import { sessionHelper } from "./agentSessionUpdateTestHelpers.js";
import { createSessionsService } from "./vibe64SessionsTestHelpers.js";
import { commandRunner, git } from "./connectedCopiesTestHelpers.js";
import { fixture as routingFixture, reportOutcome } from "../fixtures/assistantRouting.js";
import { startPlan } from "../fixtures/assistantPlanFlow.js";
import { manageWorkPlan, readPlanState } from "../../packages/vibe64-terminals/src/server/assistantWorkPlan.js";
import { PLAN_WAITING_WHY, planRunState } from "../../packages/vibe64-terminals/src/shared/planState.js";
import { readSourceState } from "../../packages/vibe64-terminals/src/server/planSourceChanges.js";

const execFileAsync = promisify(execFile);
const PERSON = { id: "person-1" };
// Save and Update run Git and a few managed jobs on small repositories; far past that, one waits for something it
// must not wait for.
const BOUND_MS = 60_000;
const short = commit => commit.slice(0, 12);

/**
 * Settles with `work`, or fails naming `waitingFor` once the bound passes.
 * @param {Promise<unknown>} work
 * @param {string} waitingFor
 */
async function bounded(work, waitingFor) {
  let timer;
  const bound = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Still waiting after ${BOUND_MS} ms: ${waitingFor}`)), BOUND_MS);
  });
  try {
    return await Promise.race([work, bound]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Two sessions of one project with no GitHub, its saved versions in a managed Git repository, each session's
 * source made as Vibe64 makes it and its main chat set to save automatically. Below them, the real Save, Update and
 * update check: the terminals' over Git and the managed jobs, the sessions' over those, in the terminals' slots as
 * the sessions feature fills them, and `vibe64-helper session ...` over the session command the terminals compose.
 * A session's `agentRuns` say whether its main chat turn runs; `steers` are the notes sent into a running turn.
 * @param {import("node:test").TestContext} t
 * @param {{ first?: string, sessionAgent?: object }} [options] the first session's id (the second is beta), and the
 *   agent the terminals' Save asks to name its commit (none answers by default, so Save names it from its checkpoint)
 */
async function twoSessions(t, { first = "alpha", sessionAgent = {} } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-agent-session-save-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const seed = path.join(root, "seed");
  await git(root, ["init", "--initial-branch=main", seed]);
  await writeFile(path.join(seed, "shared.txt"), "initial\n");
  await git(seed, ["add", "."]);
  await git(seed, ["commit", "-m", "initial"]);
  const canonicalRepositoryPath = path.join(root, "canonical-repository", "repository.git");
  const script = text => execFileAsync("bash", ["-lc", text], { cwd: root });
  await script(canonicalRepositoryInitializeScript({ defaultBranch: "main", repositoryPath: canonicalRepositoryPath }));
  await script(canonicalRepositoryInstallRefScript({ repositoryPath: canonicalRepositoryPath,
    sourceRef: "refs/heads/main", sourceRepository: seed, targetRef: "refs/heads/main" }));
  const projectRecord = {
    canonicalRepositoryPath,
    ownerUserKey: "owner",
    path: path.join(root, "project-cache"),
    repository: { defaultBranch: "main", mode: "managed_git" },
    repositoryMode: "managed_git",
    slug: "project"
  };
  const records = createVibe64SessionStore({
    logger: silentLogger,
    projectContextRoot: path.join(root, "authority"),
    projectRuntimeRoot: path.join(root, "runtime"),
    projectSessionSourceRoot: path.join(root, "managed")
  });
  await Promise.all(["authority", "runtime"].map(name => mkdir(path.join(root, name), { recursive: true })));
  const sessions = {};
  for (const sessionId of [first, "beta"]) {
    await records.createSession({ metadata: {}, runtimeKind: "genesis", sessionId });
    const metadata = {
      assistant_routing: JSON.stringify({ mode: "auto", autoSave: true }),
      assistant_routing_request: JSON.stringify({ submittedBy: PERSON }),
      label: sessionId === first ? "Passes" : "Inbox"
    };
    const created = await createSessionSource({
      env: process.env,
      project: projectRecord,
      runCommand: commandRunner,
      runtime: { projectContextRoot: root, projectSessionSourceRoot: path.join(root, "sessions") },
      session: { sessionId },
      store: { mutateSession: (_id, write) => write(), writeMetadataValue: async (_id, name, value) => { metadata[name] = value; } }
    });
    sessions[sessionId] = { agentRuns: [], metadata, sessionId, sourcePath: created.sourcePath, status: "active" };
  }
  // The store's own background tasks, conversations, locks and where each session's plan is kept; each session and its
  // metadata stay the fixture's.
  const store = {
    listSessionConversations: records.listSessionConversations,
    mutateSession: (_sessionId, operation) => operation(),
    paths: records.paths,
    readBackgroundTask: records.readBackgroundTask,
    readMetadataValue: async (sessionId, name) => sessions[sessionId].metadata[name] || "",
    readSession: async sessionId => sessions[sessionId],
    readSessionSourceDescriptor: async sessionId => sessions[sessionId],
    runSessionExclusive: records.runSessionExclusive,
    writeBackgroundTaskEvent: records.writeBackgroundTaskEvent,
    writeMetadataValue: async (sessionId, name, value) => { sessions[sessionId].metadata[name] = value; },
    deleteMetadataValue: async (sessionId, name) => { delete sessions[sessionId].metadata[name]; }
  };
  // The project's runtime state root, where Save records which session saved each version.
  const runtime = {
    getSessionChange: async sessionId => sessions[sessionId],
    getSessionWithoutSource: async sessionId => sessions[sessionId],
    listSessionSummaries: async () => Object.values(sessions),
    stateRoot: path.join(root, "runtime"),
    store
  };
  const project = {
    createRuntimeWithoutSource: async () => runtime,
    readCurrentProject: async () => projectRecord,
    readRepositoryWorkflow: async () => ({ requirePullRequest: false }),
    runProjectSourceExclusive: operation => operation()
  };
  const state = createServiceState({ readClaudeAccountStatus: async () => ({ loggedIn: false }) });
  const sessionAccess = createServiceSessionAccess({ logger: silentLogger, project, publishSessionChanged: {} });
  const codexGitCommand = { sessionWorkSaveContext: async () => ({ commandOptions: {}, runCommand: commandRunner }) };
  const terminalWork = createServiceSessionWork({
    agentConversations: {},
    codexGitCommand,
    env: {},
    logger: silentLogger,
    project,
    sessionAccess,
    sessionAgent,
    state,
    workspacePreparation: { invalidateWorkspaceSetup: async () => {}, waitForRunningPreparation: async () => false },
    workspaceSetup: { isRunning: () => false }
  });
  const inspection = createServiceSessionWorkInspection({ codexGitCommand, env: {}, project, sessionAccess, sessionWork: terminalWork });
  const steers = [];
  const noteMainChat = createMainChatNote({
    assistantContext: { assistantSessionOptions: async (_sessionId, options) => ({ ...options, runtime }) },
    logger: silentLogger,
    async sendAgentMessage(_sessionId, message) {
      steers.push(message);
      return { delivered: true };
    },
    sessionAgent: { sessionState: async sessionId => ({ turn: { active: sessions[sessionId].agentRuns.length > 0 } }) }
  });
  const terminals = {
    checkSessionUpdates: inspection.checkSessionUpdates,
    inspectSessionUpdateFailure: inspection.inspectSessionUpdateFailure,
    inspectSessionWork: inspection.inspectSessionWork,
    noteMainChat,
    recoverSessionWorkSave: terminalWork.recoverSessionWorkSave,
    recoverSessionWorkUpdate: terminalWork.recoverSessionWorkUpdate,
    retireSessionWorkSave: terminalWork.retireSessionWorkSave,
    saveSessionWork: terminalWork.saveSessionWork,
    updateSessionWork: terminalWork.updateSessionWork
  };
  const workOperations = createSessionWorkOperations();
  const workspaceSetup = { prepareUpdatedWorkspace: async () => {} };
  const repositoryUpdates = createSessionRepositoryUpdates({ project, publishSessionChanged: async () => {}, terminals, workOperations });
  const work = createSessionWork({
    project,
    publishSessionChanged: async () => {},
    recovery: createSessionWorkRecovery({ terminals, workOperations, workspaceSetup }),
    repositoryUpdates,
    terminals,
    workOperations,
    workspaceSetup
  });
  // As the sessions feature fills the terminals' slots.
  const slots = createServiceHostSlots({ state });
  slots.setSessionUpdate(work.updateSessionWork);
  slots.setSessionSave(work.saveToCurrentDestination);
  const { agentSessionCommand } = createServiceCommandServices({
    env: {},
    inspectAssistantAccess: async () => ({}),
    logger: silentLogger,
    stagingEnvironmentProvider: {},
    project: {
      ...project,
      createSessionStore: async () => store,
      inspectWorkspaceSetup: async () => ({ diagnostics: [], status: "ready", steps: [] }),
      projectEnvironmentStatus: async () => ({ status: "ready" }),
      runInProjectContext: (_slug, operation) => operation()
    },
    projectServices: { assertOpen() {}, ensure: async () => ({}) },
    publishAgentSessionChanged: async () => {},
    publishSessionChanged: { outputTarget: async () => {} },
    recordSessionSaveMessage: terminalWork.recordSessionSaveMessage,
    recordWorkflowOutcome: async () => ({}),
    runCodexGitGatewayCommand: async () => ({}),
    savedEnvValueLinks: {},
    sendAgentMessage: async () => ({}),
    sessionAccess: {},
    state,
    workspacePreparation: {}
  });
  const helpers = {};
  for (const session of Object.values(sessions)) {
    const run = await sessionHelper(t, agentSessionCommand, session);
    helpers[session.sessionId] = async (args, stdin) => {
      const answer = await bounded(run(args, stdin), `${session.sessionId}: vibe64-helper session ${args.join(" ")}`);
      return { ...answer, json: args.includes("--json") && answer.stdout ? JSON.parse(answer.stdout) : null };
    };
  }
  return {
    canonical: ref => git(root, ["--git-dir", canonicalRepositoryPath, "rev-parse", ref]),
    canonicalGit: args => git(root, ["--git-dir", canonicalRepositoryPath, ...args]),
    canonicalFile: file => git(root, ["--git-dir", canonicalRepositoryPath, "show", `main:${file}`]),
    canonicalMessage: ref => git(root, ["--git-dir", canonicalRepositoryPath, "log", "-1", "--format=%B", ref]),
    helpers,
    project,
    repositoryUpdates,
    runtime,
    sessions,
    state,
    steers,
    terminals,
    work
  };
}

test("two sessions of a project with no GitHub coordinate through its main: each saves its finished stage itself, the other updates onto it", async (t) => {
  const p = await twoSessions(t);
  const { alpha, beta } = p.sessions;
  const initial = await p.canonical("main");
  await writeFile(path.join(beta.sourcePath, "beta-notes.txt"), "beta's own work\n");

  // Alpha's AI finished and checked a stage of its plan, and saves it from inside its own turn. Routing dispatches
  // the turn under the agent-write lock and releases it once the AI accepts the message.
  await writeFile(path.join(alpha.sourcePath, "feature.txt"), "alpha's finished stage\n");
  assert.equal((await runVibe64AgentWriteExclusive(p.runtime, "alpha", async () => "accepted", { operation: "assistant-operation" })).acquired, true);
  alpha.agentRuns = [{ active: true }];
  const saved = await p.helpers.alpha(["save", "--json"]);
  const turnStillRunning = alpha.agentRuns.length > 0;
  alpha.agentRuns = [];

  assert.equal(saved.code, 0, saved.stderr || saved.stdout);
  assert.equal(turnStillRunning, true, "the answer arrived while alpha's turn was running");
  const alphaCommit = await p.canonical("main");
  assert.notEqual(alphaCommit, initial);
  assert.deepEqual(
    [saved.json.status, saved.json.repositories, saved.json.savedFiles, saved.json.onSavedVersion],
    ["saved", [{ name: "this session", commit: short(alphaCommit) }], ["feature.txt"], true]
  );
  assert.match(saved.json.next, /Tell the other sessions you are working with \(vibe64-helper session message-project\)/u);
  assert.equal(await p.canonicalFile("feature.txt"), "alpha's finished stage");
  // The command's answer told the AI: no steer interrupts the command waiting for it, and no note waits either.
  assert.deepEqual(p.steers, []);
  assert.equal(alpha.metadata[MAIN_CHAT_NOTE_METADATA_KEY], undefined);
  assert.equal((await runVibe64AgentWriteExclusive(p.runtime, "alpha", async () => "free", { operation: "assistant-operation" })).acquired, true,
    "Save released alpha's agent-write lock");
  // Saved work is not saved twice.
  alpha.agentRuns = [{ active: true }];
  const again = await p.helpers.alpha(["save", "--json"]);
  alpha.agentRuns = [];
  assert.deepEqual([again.code, again.json.status], [1, "nothing_to_save"]);

  // Beta's update check, which the project's update probe runs once main moves, finds it behind alpha's save.
  assert.equal(beta.metadata.canonical_commit, alphaCommit, "alpha's Save told beta where main is now");
  await p.repositoryUpdates.checkSessionUpdates("beta", { force: true });
  const status = await p.helpers.beta(["status", "--json"]);
  assert.equal(status.code, 0, status.stderr);
  assert.deepEqual(
    [status.json.repository.updateFirst.reason, status.json.repository.updateFirst.behind, status.json.repository.updateFirst.canonicalCommit],
    ["behind", 1, alphaCommit]
  );
  // Alpha's Save recorded itself as the saver, so beta's status names alpha's session by its name.
  assert.equal(status.json.repository.updateFirst.incomingVersions[0].savedBy, "Passes");
  assert.equal(status.json.tools.save, "vibe64-helper session save");

  // Beta's AI tries to save before updating: Save itself refuses, and the answer names the Update.
  beta.agentRuns = [{ active: true }];
  const early = await p.helpers.beta(["save", "--json"]);
  assert.deepEqual([early.code, early.json.status, early.json.code], [1, "update_first", "vibe64_session_save_update_required"]);
  // Through the real Save: how many newer versions, when, which session saved them and how many files, then the fix.
  assert.match(early.json.message, new RegExp("^Not saved: Main has 1 newer saved version \\((just now|1 minute ago), " +
    "from the Passes session, 1 file\\)\\. Update this session to take it in \\(your unsaved work stays\\), then Save\\.$", "u"));
  assert.match(early.json.next, /^Run vibe64-helper session update, which keeps this session's unsaved work,/u);
  assert.match(early.json.next, /never offer the person a merge/u);
  assert.equal(await p.canonical("main"), alphaCommit, "a refused Save publishes nothing");

  const updated = await p.helpers.beta(["update", "--json"]);
  assert.equal(updated.code, 0, updated.stderr || updated.stdout);
  assert.deepEqual([updated.json.status, updated.json.changedFiles], ["updated", ["feature.txt"]]);
  assert.equal(await readFile(path.join(beta.sourcePath, "feature.txt"), "utf8"), "alpha's finished stage\n");
  assert.equal(await readFile(path.join(beta.sourcePath, "beta-notes.txt"), "utf8"), "beta's own work\n");

  const betaSaved = await p.helpers.beta(["save", "--json"]);
  beta.agentRuns = [];
  assert.equal(betaSaved.code, 0, betaSaved.stderr || betaSaved.stdout);
  const betaCommit = await p.canonical("main");
  assert.deepEqual([betaSaved.json.repositories[0].commit, betaSaved.json.savedFiles], [short(betaCommit), ["beta-notes.txt"]]);
  assert.equal(await git(beta.sourcePath, ["rev-parse", `${betaCommit}^`]), alphaCommit, "beta's save builds on alpha's");
  assert.equal(await p.canonicalFile("feature.txt"), "alpha's finished stage");
  assert.equal(await p.canonicalFile("beta-notes.txt"), "beta's own work");
  assert.equal(alpha.metadata.canonical_commit, betaCommit, "and alpha is told in turn");
});

// A caller in the server's own process (a check that saves the session it pinned) names its commit itself: the
// commit's message is exactly the one given, trimmed, and no AI is asked to name it. Without one, Save names it as
// before. A message that is not one or more lines of at most 2000 characters without NUL is refused before anything,
// and Save's action input, which its route and the assistant's tool go through, refuses the field.
test("a Save an in-process caller names is committed with exactly its message and no AI naming it, and an invalid one is refused", async (t) => {
  const destinationReview = { branch: "main", mode: "managed_git", repository: "project", sessionId: "alpha" };
  const actionInput = { destinationReview, sessionId: "alpha" };
  assert.deepEqual(sessionSaveInputValidator.schema.create(actionInput).errors, {});
  assert.deepEqual(Object.keys(sessionSaveInputValidator.schema.create({ ...actionInput, commitMessage: "Named" }).errors),
    ["commitMessage"]);
  const asked = [];
  const sessionAgent = new Proxy({}, { get: (_agent, name) => {
    if (typeof name === "string") asked.push(name);
    return undefined;
  } });
  const p = await twoSessions(t, { sessionAgent });
  const shared = path.join(p.sessions.alpha.sourcePath, "shared.txt");
  const before = await p.canonical("main");
  await writeFile(shared, "named by its caller\n");
  for (const commitMessage of ["", " \n ", "a\0b", "x".repeat(2001), 42, null]) {
    const refused = await bounded(p.work.saveToCurrentDestination("alpha", { commitMessage, vibe64User: PERSON }),
      "the Save of an invalid message");
    assert.equal(refused.code, "vibe64_session_save_commit_message_invalid", JSON.stringify(commitMessage));
    assert.match(refused.error, /commitMessage/u);
  }
  assert.equal(await p.canonical("main"), before, "an invalid message saved nothing");
  const message = "Release check: the lock pins public 6b7a1c878ff6\n\nstarted by owner at 2026-11-27T11:42:00.000Z: \"FINAL3\"";
  const named = await bounded(p.work.saveToCurrentDestination("alpha", { commitMessage: `  ${message}\n`, vibe64User: PERSON }),
    "the named Save");
  assert.equal(named.ok, true, named.error);
  assert.equal(await p.canonicalMessage("main"), message);
  assert.deepEqual(asked, [], "no AI was asked to name it");
  await writeFile(shared, "named by Save\n");
  const unnamed = await bounded(p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON }), "the unnamed Save");
  assert.equal(unnamed.ok, true, unnamed.error);
  assert.notEqual(asked.length, 0, "without a message Save asks its AI to name it");
  assert.match(await p.canonicalMessage("main"), /^Save work [0-9a-f]{12}$/u);
});

// The session's AI, which found and fixed what it saves, records the commit's story with `vibe64-helper session
// save-message` once its work is final; whichever way Save then starts, it commits that message word for word and no
// Helper names it. A generic or malformed message is refused as the Helper's subject is, and records nothing. Once
// saved, the message is spent: the next Save, of work with no message (a person's own edit), falls back to the Helper.
test("a Save after the session's AI recorded its message commits it word for word; without one the Helper names it", async (t) => {
  const asked = [];
  const sessionAgent = new Proxy({}, { get: (_agent, name) => {
    if (typeof name === "string") asked.push(name);
    return undefined;
  } });
  const p = await twoSessions(t, { sessionAgent });
  const { alpha } = p.sessions;
  for (const [message, pattern] of [
    ["Save work", /subject is generic/u],
    ["Update files\n\nSymptom: none.", /subject is generic/u],
    ["Fix the helper's PATH\nSymptom: no blank line.", /one blank line/u],
    ["Fix the helper's PATH\n\nSymptom: \u0007 bell.", /without control characters/u],
    ["\"Fix the helper's PATH\"", /first line must be its subject/u],
    ["x".repeat(73), /at most 72/u]
  ]) {
    const refused = await p.helpers.alpha(["save-message"], message);
    assert.equal(refused.code, 1, message);
    assert.match(refused.stderr, pattern, message);
  }
  assert.equal(alpha.metadata.session_save_message, undefined, "a refused message records nothing");
  assert.match((await p.helpers.alpha(["save-message", "--show"])).stdout, /^No commit message is recorded/u);

  const story = [
    "Give commands started through the session helper the session's tool PATH",
    "",
    "Symptom: tests fail with \"Command failed with ENOENT: git ... diff --name-only\".",
    "Cause: the test machine's PATH lacked the session's git, so spawning it failed.",
    "Class: every command started through the same helper; all now take the session",
    "PATH, and a search found no other place that builds its own.",
    "Guard: a test starts the helper with a stripped PATH and fails if git is missing."
  ].join("\n");
  const shared = path.join(alpha.sourcePath, "shared.txt");
  await writeFile(shared, "fixed by the session's AI\n");
  const recorded = await p.helpers.alpha(["save-message"], `\n${story}\n\n`);
  assert.equal(recorded.code, 0, recorded.stderr);
  assert.equal((await p.helpers.alpha(["save-message", "--show"])).stdout, `${story}\n`);

  const saved = await bounded(p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON }), "the Save of the AI's message");
  assert.equal(saved.ok, true, saved.error);
  assert.equal(await p.canonicalMessage("main"), story);
  assert.deepEqual(asked, [], "no Helper was asked to name it");
  assert.equal(alpha.metadata.session_save_message, undefined, "the message is spent once saved");

  await writeFile(shared, "a person's own edit\n");
  const unnamed = await bounded(p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON }), "the Save without a message");
  assert.equal(unnamed.ok, true, unnamed.error);
  assert.notEqual(asked.length, 0, "without a message Save asks its Helper to name it");
  assert.match(await p.canonicalMessage("main"), /^Save work [0-9a-f]{12}$/u);
});

// A recorded message describes only the work it was recorded on: Save compares the tree it commits with the one the
// message was recorded on. Work changed since (the AI went on, or the person edited a file) is not what the message
// says, so Save names the commit as it does without one, and its status line says the recorded message was older
// than the work. A message recorded before messages kept their work's tree is never used either.
test("a Save of work changed after the AI recorded its message does not use it, and says the message was older", async (t) => {
  const asked = [];
  const sessionAgent = new Proxy({}, { get: (_agent, name) => {
    if (typeof name === "string") asked.push(name);
    return undefined;
  } });
  const p = await twoSessions(t, { sessionAgent });
  const { alpha } = p.sessions;
  await writeFile(path.join(alpha.sourcePath, "shared.txt"), "the work the message describes\n");
  const recorded = await p.helpers.alpha(["save-message"], "Describe the first half of the work");
  assert.equal(recorded.code, 0, recorded.stderr);
  await writeFile(path.join(alpha.sourcePath, "later.txt"), "work done after the message was recorded\n");

  const saved = await bounded(p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON }), "the Save of later work");
  assert.equal(saved.ok, true, saved.error);
  assert.match(await p.canonicalMessage("main"), /^Save work [0-9a-f]{12}$/u);
  assert.equal(await p.canonicalFile("later.txt"), "work done after the message was recorded");
  assert.notEqual(asked.length, 0, "Save asks its Helper to name it, as without a message");
  assert.equal(saved.recordedMessageOlder, true);
  assert.match(saved.operation.message, /^Session work was saved\.\nThe commit message recorded for this Save was older than the work, so it was not used\.$/u);
  assert.equal(alpha.metadata.session_save_message, undefined, "the record is cleared once Save saved");

  alpha.metadata.session_save_message = "Describe work in the record's earlier form";
  assert.match((await p.helpers.alpha(["save-message", "--show"])).stdout, /^No commit message is recorded/u);
  await writeFile(path.join(alpha.sourcePath, "shared.txt"), "a person's own edit\n");
  const unrecorded = await bounded(p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON }), "the Save of an earlier record");
  assert.equal(unrecorded.ok, true, unrecorded.error);
  assert.match(await p.canonicalMessage("main"), /^Save work [0-9a-f]{12}$/u);
  assert.equal(unrecorded.recordedMessageOlder, true);
});

// Issue #322, 16 Dec 2026: a Save behind main updates first, and Update brings other sessions' work into the session's
// tree. The session's own work is what it was, so the message recorded on it is still its commit's message.
test("a recorded message survives an Update that brings in other sessions' work, and describes the Save after it", async (t) => {
  const p = await twoSessions(t);
  const { alpha, beta } = p.sessions;
  const story = "Reviews read public/ and online/, never the composed app";
  await writeFile(path.join(alpha.sourcePath, "shared.txt"), "the work the message describes\n");
  const recorded = await p.helpers.alpha(["save-message"], story);
  assert.equal(recorded.code, 0, recorded.stderr);
  await writeFile(path.join(beta.sourcePath, "beta-notes.txt"), "beta's own work\n");
  assert.equal((await bounded(p.work.saveToCurrentDestination("beta", { vibe64User: PERSON }), "beta's Save")).ok, true);
  const updated = await p.helpers.alpha(["update", "--json"]);
  assert.equal(updated.code, 0, updated.stderr || updated.stdout);

  const saved = await bounded(p.work.saveToCurrentDestination("alpha", { vibe64User: PERSON }), "alpha's Save after its Update");
  assert.equal(saved.ok, true, saved.error);
  assert.equal(await p.canonicalMessage("main"), story);
  assert.notEqual(saved.recordedMessageOlder, true);
});

test("while automatic save is off the command saves nothing, through the real Save", async (t) => {
  const p = await twoSessions(t);
  const { alpha } = p.sessions;
  const initial = await p.canonical("main");
  alpha.metadata.assistant_routing = JSON.stringify({ mode: "auto", autoSave: false });
  await writeFile(path.join(alpha.sourcePath, "feature.txt"), "unsaved\n");
  alpha.agentRuns = [{ active: true }];

  const refused = await p.helpers.alpha(["save", "--json"]);

  assert.deepEqual([refused.code, refused.json.status, refused.json.code], [1, "not_allowed", "vibe64_agent_session_save_off"]);
  assert.equal(await p.canonical("main"), initial);
  assert.equal(await p.runtime.store.readBackgroundTask("alpha", "save-work"), null, "no Save started");
});

test("a person's Save while the session's turn runs, through the real Save, is not the turn's change: no plan check and no Senior's review follow its commit", async (t) => {
  const p = await twoSessions(t, { first: "session-1" });
  const session = p.sessions["session-1"];
  const { source_kind, source_path, source_path_authority } = session.metadata;
  // The session's Main chat routing, sharing the service's registry of the writes that run while the AI works.
  const f = await routingFixture(t, { mode: "senior" }, { readyPlan: false, writes: p.state.writesWhileAssistantWorks,
    sourceMetadata: { source_kind, source_path, source_path_authority } });
  await manageWorkPlan(f.context, { operation: "new", text: "# Contact threads\n\n- [ ] Store contact threads\n" }, "senior",
    { sourceState: () => readSourceState(f.context.session) });
  // An earlier turn's work, not saved yet; the turn implementing the plan starts.
  await writeFile(path.join(session.sourcePath, "feature.txt"), "an earlier turn's work\n");
  await f.service.send("session-1", { messageId: "request-1", message: "Build the contact threads", submissionKind: "send" }, f.context);
  // Asked to build it, the turn starts the plan first (plan start).
  await startPlan(f);
  // The person saves while the turn runs: the real Save commits that work and publishes it.
  session.agentRuns = [{ active: true }];
  const saved = await bounded(p.work.saveToCurrentDestination("session-1", { vibe64User: PERSON }), "the person's Save");
  assert.equal(saved.ok, true, saved.error);
  assert.equal(await p.canonicalFile("feature.txt"), "an earlier turn's work");
  // The turn changes nothing itself, asks the person a numbered question, reports its outcome on the plan and ends.
  await reportOutcome(f, "wait", { involved: true, explanation: "Which store should the threads use?", waitsFor: "your answer to question 1" });
  f.context.runtime.store.readConversationTail = async () => [{ user: { messageId: f.state().messageId, text: "Build the contact threads" },
    messages: [{ role: "assistant", text: "[1] Which store should the threads use?\nPossible answers:\n- Redis\n- PostgreSQL" }] }];
  session.agentRuns = [];
  await f.service.afterTurn("session-1", { payload: { agentRun: { active: false, state: "completed", providerTurnId: f.state().turnId } } },
    f.context);
  // The simple plan machine (7 Dec 2026): the turn that asked leaves the plan on in Building, waiting for the person's
  // answer (15 Dec 2026), and its request ends; nothing else runs, so the Save's commit started no plan check and no
  // Senior's review.
  assert.equal(f.sends.length, 1, "the Save's commit is not the turn's change");
  const record = await readPlanState(f.context);
  assert.deepEqual([planRunState(record), record.on, record.phase, record.waiting.kind, record.waiting.why],
    ["waiting", true, "building", "question", PLAN_WAITING_WHY.question]);
});

// The owner, 13 Dec 2026: a pass is finished when its completed plan is archived, and its work stays a commit of its own
// on main whenever the person saves. Automatic save runs the ordinary Update first when main has newer saved work, and
// Update keeps the pass's record a commit of its own, so the Save after it still splits there.
test("automatic save behind main updates, then saves a finished pass's work as a commit of its own and the later work as the next", async (t) => {
  const p = await twoSessions(t);
  const { alpha, beta } = p.sessions;
  const commit = async (source, file, text, message) => {
    await mkdir(path.dirname(path.join(source, file)), { recursive: true });
    await writeFile(path.join(source, file), text);
    await git(source, ["add", file]);
    await git(source, ["commit", "-m", message]);
  };
  // Alpha's pass: its work, the record Genesis committed when its plan was archived, then work after it.
  await commit(alpha.sourcePath, "guard.txt", "guarded\n", "Guard the app");
  await commit(alpha.sourcePath, "genesis/passes.json", "{\"security-pass\":{}}\n", "Guard the app\n\nPass finished: Security pass at 1a2b3c4");
  await writeFile(path.join(alpha.sourcePath, "later.txt"), "after the pass\n");
  // Beta saved meanwhile, so alpha is behind main.
  await writeFile(path.join(beta.sourcePath, "beta-notes.txt"), "beta's own work\n");
  assert.equal((await bounded(p.work.saveToCurrentDestination("beta", { vibe64User: PERSON }), "beta's Save")).ok, true);
  const betaCommit = await p.canonical("main");

  let saveAfterPlan;
  createSessionsService({
    project: { ...p.project, createRuntime: p.project.createRuntimeWithoutSource },
    terminals: { ...p.terminals, setPlanCompleted(handler) { saveAfterPlan = handler; } }
  });
  const note = await bounded(saveAfterPlan("alpha", { submittedBy: PERSON }), "alpha's automatic save");

  assert.equal(note, "Updated this session onto the newer saved work, then saved automatically.");
  const commits = (await p.canonicalGit(["rev-list", "--reverse", `${betaCommit}..main`])).split("\n");
  const saved = await Promise.all(commits.map(async (id) => ({
    message: await p.canonicalGit(["log", "-1", "--format=%B", id]),
    files: (await p.canonicalGit(["diff-tree", "--no-commit-id", "--name-only", "-r", id])).split("\n").sort()
  })));
  assert.deepEqual(saved.map(({ files }) => files), [["genesis/passes.json", "guard.txt"], ["later.txt"]]);
  assert.equal(saved[0].message, "Guard the app\n\nPass finished: Security pass at 1a2b3c4");
  assert.equal(await p.canonicalFile("beta-notes.txt"), "beta's own work");
});
