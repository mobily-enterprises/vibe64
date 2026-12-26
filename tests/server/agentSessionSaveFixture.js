// The two-session fixture of the real Save and Update tests (agentSessionSave.integration.test.js,
// agentSessionSaveMessage.integration.test.js, gitUpkeepSave.integration.test.js): two sessions of a project with no
// GitHub over a managed Git repository.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import {
  canonicalRepositoryInitializeScript,
  canonicalRepositoryInstallRefScript
} from "../../packages/vibe64-execution/src/server/repositoryStorage.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { createSessionRepositoryUpdates } from "../../packages/vibe64-sessions/src/server/sessionRepositoryUpdates.js";
import { createSessionWork } from "../../packages/vibe64-sessions/src/server/sessionWork.js";
import { createSessionWorkOperations } from "../../packages/vibe64-sessions/src/server/sessionWorkOperations.js";
import { createSessionWorkRecovery } from "../../packages/vibe64-sessions/src/server/sessionWorkRecovery.js";
import { createMainChatNote } from "../../packages/vibe64-terminals/src/server/mainChatNote.js";
import { createServiceCommandServices } from "../../packages/vibe64-terminals/src/server/serviceCommandServices.js";
import { createServiceHostSlots } from "../../packages/vibe64-terminals/src/server/serviceHostSlots.js";
import { createServiceSessionAccess } from "../../packages/vibe64-terminals/src/server/serviceSessionAccess.js";
import { sessionPassRunOpen, sessionPassUnproven } from "../../packages/vibe64-terminals/src/server/serviceSessionRecords.js";
import { createServiceSessionWork } from "../../packages/vibe64-terminals/src/server/serviceSessionWork.js";
import { createServiceSessionWorkInspection } from "../../packages/vibe64-terminals/src/server/serviceSessionWorkInspection.js";
import { createServiceState } from "../../packages/vibe64-terminals/src/server/serviceState.js";
import { createSessionSource } from "../../packages/vibe64-terminals/src/server/sessionSource.js";
import { sessionHelper } from "./agentSessionUpdateTestHelpers.js";
import { commandRunner, git } from "./connectedCopiesTestHelpers.js";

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
 * @param {number} [boundMs] the bound, when a test's work is known to take far less than Save's and Update's
 */
async function bounded(work, waitingFor, boundMs = BOUND_MS) {
  let timer;
  const bound = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`Still waiting after ${boundMs} ms: ${waitingFor}`)), boundMs);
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
 * @param {{ first?: string, logger?: object, sessionAgent?: object }} [options] the first session's id (the second is
 *   beta), the session store's logger (silent by default; its session locks log each acquisition and release), and the
 *   agent the terminals' Save asks to name its commit (none answers by default, so Save names it from its checkpoint)
 */
async function twoSessions(t, { first = "alpha", logger = silentLogger, sessionAgent = {}, sessionWorkSaveContext } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-agent-session-save-"));
  // The service's own work after a Save or Update has answered (its Git upkeep) ends before its folders go.
  const state = createServiceState({ readClaudeAccountStatus: async () => ({ loggedIn: false }) });
  t.after(async () => {
    await Promise.allSettled(state.shutdownWork);
    await rm(root, { force: true, recursive: true });
  });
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
    logger,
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
  const sessionAccess = createServiceSessionAccess({ logger: silentLogger, project, publishSessionChanged: {} });
  // The Git command execution of the person who last sent each session a message; a test without one gives its own.
  const codexGitCommand = { sessionWorkSaveContext: sessionWorkSaveContext || (async () => ({ commandOptions: {}, runCommand: commandRunner })) };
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
    updateSessionWork: terminalWork.updateSessionWork,
    upkeepIdleSessionRepositories: terminalWork.upkeepIdleSessionRepositories
  };
  const workOperations = createSessionWorkOperations();
  const workspaceSetup = { prepareUpdatedWorkspace: async () => {} };
  const repositoryUpdates = createSessionRepositoryUpdates({ project, publishSessionChanged: async () => {}, terminals, workOperations });
  const work = createSessionWork({
    passRunOpen: sessionPassRunOpen,
    passUnproven: sessionPassUnproven,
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

export { PERSON, bounded, short, twoSessions };
