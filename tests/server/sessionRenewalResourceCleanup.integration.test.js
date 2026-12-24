import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants as fsConstants, mkdtempSync } from "node:fs";
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { Readable } from "node:stream";
import test from "node:test";
import { promisify } from "node:util";

import {
  CODEX_APP_SERVER_PROVIDER_ID
} from "../../packages/vibe64-runtime/src/server/codexAppServerAgent.js";
import { CODEX_APP_SERVER_METADATA_SCHEMA_VERSION } from "@jskit-ai/assistant-core/server/codex-process";
import {
  Vibe64SessionRuntime
} from "../../packages/vibe64-runtime/src/server/runtime.js";
import {
  serializeVibe64AssistantSelection
} from "../../packages/vibe64-runtime/src/shared/index.js";
import {
  SESSION_RENEWAL_STAGE,
  SESSION_RENEWAL_STATUS,
  readSessionRenewalState
} from "../../packages/vibe64-sessions/src/server/sessionRenewalState.js";
import { createSessionArchive, prepareNothingForArchive } from "../../packages/vibe64-sessions/src/server/sessionArchive.js";
import {
  createSessionRenewalController
} from "../../packages/vibe64-sessions/src/server/sessionRenewal.js";
import { restoreStandaloneRenewalActor } from "../../packages/vibe64-sessions/src/server/sessionRenewalActors.js";
import {
  createAgentEnvCommandService,
  prepareAgentEnvCommand
} from "../../packages/vibe64-terminals/src/server/agentEnvCommand.js";
import { NO_STAGING_ENVIRONMENT } from "../../packages/vibe64-terminals/src/server/stagingEnvironment.js";
import { NO_SAVED_ENV_VALUE_LINKS } from "../../packages/vibe64-terminals/src/server/savedEnvValueLinks.js";
import {
  createAgentPreviewCommandService,
  prepareAgentPreviewCommand
} from "../../packages/vibe64-terminals/src/server/agentPreviewCommand.js";
import {
  storeCodexAttachment
} from "../../packages/vibe64-terminals/src/server/codexAttachments.js";
import {
  createService as createTerminalService
} from "../../packages/vibe64-terminals/src/server/service.js";
import { terminalsServiceCollaborators } from "../fixtures/terminalsServiceCollaborators.js";
import {
  codexTerminalNamespace,
  outputTargetTerminalNamespace
} from "../../packages/vibe64-terminals/src/server/terminalShared.js";
import {
  createService as createProjectService
} from "../../packages/vibe64-project/src/server/service.js";
import {
  configureStudioProjectContext,
  createStudioProjectContext
} from "../../packages/vibe64-core/src/server/studioProjectContext.js";
import {
  SESSION_SOURCE_PATH_AUTHORITY_MANAGED
} from "../../packages/vibe64-core/src/server/sessionSourcePath.js";
import {
  closeTerminalSessionsForNamespace,
  listTerminalSessions,
  startTerminalSession
} from "../../packages/vibe64-execution/src/server/engines/terminalSessions.js";
import { configureVibe64Host } from "../../packages/vibe64-execution/src/server/index.js";
import {
  defineSessionRenewalHandoverText,
  sessionRenewalManualHandoverTemplate
} from "../../packages/vibe64-terminals/src/server/sessionRenewalHandover.js";
import {
  managedSessionSourceRoot,
  projectRuntimeRoot,
  sourcePath,
  withTemporaryRoot,
  projectServiceCollaborators
} from "./vibe64TestHelpers.js";

// The file's own host, in its own process: its home, state and system and projects roots are below a temporary folder
// of its own, never the shell's (a Vibe64 session's VIBE64_PROJECTS_ROOT, or the person's ~/.local/state/vibe64), and
// go with it. withTemporaryRoot gives each test a home of its own and restores this one, even while a test that ran
// out of time still works.
const HOST_ROOT = mkdtempSync(path.join(os.tmpdir(), "v64-renewal-resources-"));
Object.assign(process.env, {
  HOME: HOST_ROOT,
  VIBE64_PROJECTS_ROOT: path.join(HOST_ROOT, "projects"),
  VIBE64_SYSTEM_ROOT: path.join(HOST_ROOT, "system")
});
// The default state folder is below the home a test is given.
delete process.env.XDG_STATE_HOME;
test.after(() => rm(HOST_ROOT, { force: true, maxRetries: 10, recursive: true, retryDelay: 20 }));

// The Git on this process's PATH. Each harness's runtime packs hold it as their Git pack, as a host's packs do: with
// packs and none for Git, session Git is found only in the system folders, and a host whose only Git is a pack (a
// Vibe64 workspace has none in /usr/bin) failed every renewal at its first Git command.
const HOST_GIT = String(process.env.PATH || "").split(path.delimiter).filter(Boolean)
  .map((directory) => path.join(directory, "git"))
  .find((candidate) => {
    try {
      accessSync(candidate, fsConstants.X_OK);
      return true;
    } catch {
      return false;
    }
  });
assert.ok(HOST_GIT, "These tests run Git, and no git is on PATH.");

// The server configures the Studio project context before any feature reads it.
configureStudioProjectContext({ env: process.env });

const execFileAsync = promisify(execFile);
// Each test renews a session of its own: terminal admission is per session for
// the whole process, so a renewal one test leaves unfinished cannot freeze the
// terminals of the next.
let renewedSessionCount = 0;
const ASSISTANT_SELECTION = Object.freeze({
  agentId: "codex",
  catalogRevision: `sha256:${"1".repeat(64)}`,
  engineId: "codex",
  modelId: "gpt-5.5",
  modelProviderId: "openai",
  schema: "vibe64.assistant-selection.v1",
  variantId: "high"
});

async function pathExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      return false;
    }
    throw error;
  }
}

// The renewal publishes a session change whenever there is something new to
// see: its draft ready for review, its failure, and its archive once its
// maintenance completes. A wait reads the renewal state again at each one until
// it is the state waited for, so it lasts as long as the renewal takes on this
// host, where every durable write waits for the disk; the test's own timeout
// ends a renewal that never gets there.
function createRenewalPublications() {
  let next = Promise.withResolvers();
  return {
    next: () => next.promise,
    async publishSessionChanged() {
      next.resolve();
      next = Promise.withResolvers();
      return null;
    }
  };
}

function publishedBeforeAbort(published, signal) {
  if (signal.aborted) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const aborted = () => resolve(false);
    signal.addEventListener("abort", aborted, { once: true });
    published.then(() => {
      signal.removeEventListener("abort", aborted);
      resolve(true);
    });
  });
}

async function untilRenewalState(context, signal, predicate) {
  for (;;) {
    // Taken before the read, so a publication during the read is not missed.
    const published = context.publications.next();
    const state = await readSessionRenewalState(context.runtime, context.predecessorId);
    if (predicate(state)) {
      return state;
    }
    if (!await publishedBeforeAbort(published, signal)) {
      assert.fail(`The renewal never reached the state this test waits for. Latest: ${JSON.stringify(state)}`);
    }
  }
}

async function initializeGitWorktree(sourceRoot) {
  await mkdir(sourceRoot, { recursive: true });
  await execFileAsync("git", ["init", "-b", "main"], { cwd: sourceRoot });
  await execFileAsync("git", ["config", "user.name", "Vibe64 test"], { cwd: sourceRoot });
  await execFileAsync("git", ["config", "user.email", "vibe64-test@example.invalid"], {
    cwd: sourceRoot
  });
  await writeFile(path.join(sourceRoot, "README.md"), "# Renewal resource proof\n", "utf8");
  await execFileAsync("git", ["add", "README.md"], { cwd: sourceRoot });
  await execFileAsync("git", ["commit", "-m", "Create renewal resource proof"], {
    cwd: sourceRoot
  });
  return (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: sourceRoot })).stdout.trim();
}

function sourceMetadata(targetRoot, sessionId, commit, { threadId = "" } = {}) {
  return {
    agent_identity_conversation_id: threadId,
    assistant_selection: serializeVibe64AssistantSelection(ASSISTANT_SELECTION),
    base_branch: "main",
    base_commit: commit,
    canonical_commit: commit,
    repository_mode: "github",
    source_default_branch: "main",
    source_kind: "session_clone",
    source_path: sourcePath(targetRoot, sessionId),
    source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED,
    source_remote_url: "https://example.invalid/renewal-resource-proof.git"
  };
}

function stoppedRuntimeMetadata(runtimeDir) {
  return {
    pid: 99_999_999,
    processExitVerifiedAt: "2026-08-25T00:00:00.000Z",
    processIdentity: {
      commandHash: "0123456789ab",
      platform: "linux-proc",
      runtimeToken: "11111111-1111-4111-8111-111111111111",
      startTimeTicks: "1",
      version: 1
    },
    processState: "stopped",
    provider: CODEX_APP_SERVER_PROVIDER_ID,
    runtimeDir,
    schemaVersion: CODEX_APP_SERVER_METADATA_SCHEMA_VERSION,
    transport: "unix"
  };
}

function handoverText(commit) {
  return [
    "# Session handover",
    "## Objective",
    "Continue the exact saved project work.",
    "## Decisions",
    "Keep the existing architecture.",
    "## Saved source",
    "- Authority: github",
    "- Repository: https://example.invalid/renewal-resource-proof.git",
    "- Ref: refs/heads/main",
    `- Commit: ${commit}`,
    "## Touched areas",
    "The current project source.",
    "## Verification",
    "The source is clean and canonical-current.",
    "## Unresolved work",
    "Continue the requested implementation.",
    "## Next action",
    "Inspect the approved handover and continue."
  ].join("\n");
}

function projectServiceProxy(project, runtime) {
  return new Proxy({}, {
    get(_target, property) {
      if (property === "createRuntime" || property === "createRuntimeWithoutSource") {
        return async () => runtime;
      }
      if (property === "createSessionStore") {
        return async () => runtime.store;
      }
      if (property === "projectExecutionEnvironment") {
        return async () => ({});
      }
      const value = Reflect.get(project, property);
      return typeof value === "function" ? value.bind(project) : value;
    }
  });
}

async function createLiveResourceSet({
  attachmentRoot,
  commandProject,
  env,
  session,
  targetRoot
}) {
  const sessionId = session.sessionId;
  const wrapperRoot = path.join(path.dirname(targetRoot), "cmd", sessionId);
  const envCommands = createAgentEnvCommandService({ logger: silentLogger,
    stagingEnvironmentProvider: NO_STAGING_ENVIRONMENT, savedEnvValueLinks: NO_SAVED_ENV_VALUE_LINKS,
    project: commandProject
  });
  const previewCommands = createAgentPreviewCommandService({ logger: silentLogger, publishSessionChanged: async () => null,
    launchTarget: {
      async launchStatus() {
        return { ok: true, previewTarget: { available: false, href: "" } };
      },
      async selectPreviewIdentity() {
        return { ok: true };
      }
    }
  });
  const preparedEnv = await prepareAgentEnvCommand({
    commandService: envCommands,
    sessionId,
    wrapperHostDir: wrapperRoot
  });
  assert.equal(preparedEnv.ok, true);
  assert.equal(await pathExists(preparedEnv.hostSocketPath), true);
  const preparedPreview = await prepareAgentPreviewCommand({
    commandService: previewCommands,
    env,
    sessionId,
    wrapperHostDir: wrapperRoot
  });
  assert.equal(preparedPreview.ok, true);
  assert.equal(await pathExists(preparedPreview.hostSocketPath), true);
  const assistantNamespace = codexTerminalNamespace(sessionId);
  const launchNamespace = outputTargetTerminalNamespace(sessionId);
  const assistant = startTerminalSession({
    args: ["-e", "process.stdin.resume(); setInterval(() => {}, 1000);"],
    command: process.execPath,
    commandPreview: "assistant renewal proof",
    cwd: session.metadata.source_path,
    namespace: assistantNamespace
  });
  const launch = startTerminalSession({
    args: ["-e", "process.stdin.resume(); setInterval(() => {}, 1000);"],
    command: process.execPath,
    commandPreview: "preview renewal proof",
    cwd: session.metadata.source_path,
    namespace: launchNamespace
  });
  const attachment = await storeCodexAttachment({
    env: {
      ...env,
      VIBE64_CODEX_ATTACHMENTS_ROOT: attachmentRoot
    },
    executionRoot: session.metadata.source_path,
    input: {
      contentType: "text/plain",
      fileName: "renewal-proof.txt",
      stream: Readable.from(["attachment owned by the predecessor\n"])
    },
    sessionId
  });
  assert.equal(attachment.ok, true, JSON.stringify(attachment));
  assert.equal(await pathExists(attachment.path), true);
  assert.equal(listTerminalSessions({ namespace: assistantNamespace }).length, 1);
  assert.equal(listTerminalSessions({ namespace: launchNamespace }).length, 1);
  return {
    assistant,
    assistantNamespace,
    attachment,
    envCommands,
    envSocketPath: preparedEnv.hostSocketPath,
    launch,
    launchNamespace,
    previewCommands,
    previewSocketPath: preparedPreview.hostSocketPath
  };
}

async function assertLiveProcessesClosed(resources) {
  assert.equal(listTerminalSessions({ namespace: resources.assistantNamespace }).length, 0);
  assert.equal(listTerminalSessions({ namespace: resources.launchNamespace }).length, 0);
  assert.equal(await pathExists(resources.envSocketPath), false);
  assert.equal(await pathExists(resources.previewSocketPath), false);
}

async function relaunchPredecessorResources(context, predecessor, targetRoot) {
  const wrapperRoot = path.join(path.dirname(targetRoot), "cmd", predecessor.sessionId);
  const preparedEnv = await prepareAgentEnvCommand({
    commandService: context.resources.envCommands,
    sessionId: predecessor.sessionId,
    wrapperHostDir: wrapperRoot
  });
  assert.equal(preparedEnv.ok, true);
  assert.equal(await pathExists(preparedEnv.hostSocketPath), true);
  const preparedPreview = await prepareAgentPreviewCommand({
    commandService: context.resources.previewCommands,
    env: context.env,
    sessionId: predecessor.sessionId,
    wrapperHostDir: wrapperRoot
  });
  assert.equal(preparedPreview.ok, true);
  assert.equal(await pathExists(preparedPreview.hostSocketPath), true);
  const assistant = startTerminalSession({
    args: ["-e", "process.stdin.resume(); setInterval(() => {}, 1000);"],
    command: process.execPath,
    commandPreview: "post-rollback assistant proof",
    cwd: predecessor.metadata.source_path,
    namespace: context.resources.assistantNamespace
  });
  const preview = startTerminalSession({
    args: ["-e", "process.stdin.resume(); setInterval(() => {}, 1000);"],
    command: process.execPath,
    commandPreview: "post-rollback preview proof",
    cwd: predecessor.metadata.source_path,
    namespace: context.resources.launchNamespace
  });
  assert.equal(assistant.ok, true);
  assert.equal(preview.ok, true);
  assert.equal(
    listTerminalSessions({ namespace: context.resources.assistantNamespace }).length,
    1
  );
  assert.equal(
    listTerminalSessions({ namespace: context.resources.launchNamespace }).length,
    1
  );
}

async function renewalHarness(targetRoot, {
  loseFirstAttachmentReleaseResponse = false,
  failSuccessorCreation = false,
  seedError = null
} = {}) {
  renewedSessionCount += 1;
  const predecessorId = `renewal-resource-predecessor-${renewedSessionCount}`;
  const projectSessionSourceRoot = managedSessionSourceRoot(targetRoot);
  const predecessorSource = sourcePath(targetRoot, predecessorId);
  const commit = await initializeGitWorktree(predecessorSource);
  const runtimeDir = path.join(
    targetRoot,
    "runtime-state",
    "codex-app-server-renewal-resource-proof"
  );
  await mkdir(runtimeDir, { recursive: true });
  await writeFile(
    path.join(runtimeDir, "runtime.json"),
    `${JSON.stringify(stoppedRuntimeMetadata(runtimeDir), null, 2)}\n`,
    "utf8"
  );
  const runtime = new Vibe64SessionRuntime({
    promptEnvironment: process.env,
    createSessionSource: async ({ expectedCommit = "", session, store }) => {
      if (session.sessionId === predecessorId) {
        return;
      }
      if (failSuccessorCreation) {
        const error = new Error("Injected successor clone failure before commit.");
        error.code = "injected_successor_clone_failure";
        error.retryable = true;
        throw error;
      }
      const successorSource = sourcePath(targetRoot, session.sessionId);
      await mkdir(path.dirname(successorSource), { recursive: true });
      await execFileAsync("git", ["clone", "--no-hardlinks", predecessorSource, successorSource]);
      const actualCommit = (await execFileAsync("git", ["rev-parse", "HEAD"], {
        cwd: successorSource
      })).stdout.trim();
      assert.equal(actualCommit, expectedCommit);
      for (const [name, value] of Object.entries(
        sourceMetadata(targetRoot, session.sessionId, actualCommit)
      )) {
        await store.writeMetadataValueForRenewal(session.sessionId, name, value);
      }
    },
    inspectSourceByDefault: false,
    projectContextRoot: targetRoot,
    projectRuntimeRoot: projectRuntimeRoot(targetRoot),
    projectSessionSourceRoot
  });
  await runtime.createSession({
    metadata: {
      ...sourceMetadata(targetRoot, predecessorId, commit, { threadId: "thread-predecessor" }),
      agent_transport_runtime_dir: runtimeDir
    },
    sessionId: predecessorId
  });
  const resourceCalls = [];
  const resourceRoot = path.join(targetRoot, "managed-resources");
  const predecessorResource = path.join(resourceRoot, predecessorId);
  await mkdir(predecessorResource, { recursive: true });
  await writeFile(path.join(predecessorResource, "database.marker"), "owned\n", "utf8");
  const project = createProjectService({ ...projectServiceCollaborators(), logger: console,
    env: {},
    projectContext: createStudioProjectContext({
      env: process.env,
      explicitManagedSourceRoot: path.join(path.dirname(targetRoot), "managed-source"),
      explicitSystemRoot: path.join(path.dirname(targetRoot), "system"),
      explicitTargetRoot: targetRoot,
      home: path.dirname(targetRoot)
    }),
    resourceEnvironmentProvider: {
      async environmentForResources() {
        return { environment: {} };
      },
      async removeSessionResources(input) {
        resourceCalls.push(input);
        await rm(path.join(resourceRoot, input.sessionId), {
          force: true,
          recursive: true
        });
        return { ok: true };
      }
    }
  });
  const commandProject = projectServiceProxy(project, runtime);
  const attachmentRoot = path.join(targetRoot, "attachments");
  const env = {
    VIBE64_CODEX_ATTACHMENTS_ROOT: attachmentRoot,
    VIBE64_RUNTIME_NAMESPACE: `renewal-resource-${randomUUID()}`
  };
  const runtimePackRoot = path.join(targetRoot, "runtime-packs");
  await mkdir(path.join(runtimePackRoot, "git", "bin"), { recursive: true });
  await symlink(HOST_GIT, path.join(runtimePackRoot, "git", "bin", "git"));
  configureVibe64Host({ runtimePackRoot });
  const codexToolHomeSource = path.join(targetRoot, "codex-tool-home");
  await mkdir(path.join(codexToolHomeSource, ".codex"), { recursive: true });
  await writeFile(
    path.join(codexToolHomeSource, ".codex", "auth.json"),
    `${JSON.stringify({
      OPENAI_API_KEY: "renewal-resource-proof-key",
      auth_mode: "api_key"
    })}\n`,
    "utf8"
  );
  const terminals = createTerminalService(terminalsServiceCollaborators({
    logger: silentLogger,
    codexTerminalController: {
      codexToolHomeRequired: false,
      codexToolHomeSource
    },
    env,
    project: commandProject
  }));
  const predecessor = await runtime.getSessionWithoutSource(predecessorId);
  const resources = await createLiveResourceSet({
    attachmentRoot,
    commandProject,
    env,
    session: predecessor,
    targetRoot
  });
  let attachmentReleaseCalls = 0;
  const sessionTerminals = {
    ...terminals,
    async assertSessionRenewalIdle() {
      return { idle: true, ok: true };
    },
    async checkSessionUpdates() {
      return {
        canonicalCommit: commit,
        canonicalSource: {
          authority: "github",
          commit,
          ref: "refs/heads/main",
          repository: "https://example.invalid/renewal-resource-proof.git"
        },
        relationship: "current",
        sessionCurrent: true,
        updateAvailable: false
      };
    },
    createSessionRenewalManualHandoverTemplate(input) {
      return sessionRenewalManualHandoverTemplate(input);
    },
    async generateSessionRenewalHandover(sessionId, _input, options) {
      await options.beforeStart({
        session: await runtime.getSessionWithoutSource(sessionId)
      });
      return {
        handover: handoverText(commit),
        threadId: "thread-predecessor",
        turnId: "turn-handover"
      };
    },
    async inspectSessionWork(_sessionId, { session: inspectedSession } = {}) {
      return {
        baseCommit: commit,
        canonicalCommit: commit,
        changedPaths: [],
        dirty: false,
        relationship: "current",
        sessionHead: commit,
        sessionMatchesCanonical: true,
        unsaved: false,
        worktreeClean: true,
        worktreeTopLevel: inspectedSession.sourcePath || inspectedSession.metadata?.source_path
      };
    },
    async releaseRenewalPredecessorAttachments(session, options) {
      attachmentReleaseCalls += 1;
      const result = await terminals.releaseRenewalPredecessorAttachments(
        session,
        options
      );
      if (loseFirstAttachmentReleaseResponse && attachmentReleaseCalls === 1) {
        const error = new Error("Injected response loss after exact attachment release.");
        error.code = "injected_attachment_release_response_loss";
        error.retryable = true;
        throw error;
      }
      return result;
    },
    async seedSessionRenewalHandover(_sessionId, input) {
      if (seedError) throw seedError;
      return {
        acknowledgement: {
          handoverHash: input.handoverHash,
          message: "Ready to continue.",
          sourceCommit: commit
        },
        threadId: "thread-successor",
        turnId: "turn-seed"
      };
    },
    validateSessionRenewalHandover(handover, { source }) {
      return defineSessionRenewalHandoverText(handover, {
        requireStructure: true,
        source
      });
    }
  };
  const publications = createRenewalPublications();
  const controller = createSessionRenewalController({
    prepareArchive: async () => undefined,
    project: {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); },
      releaseSessionResources(input) {
        return project.releaseSessionResources(input);
      }
    },
    publishSessionChanged: publications.publishSessionChanged,
    restoreRenewalActor: restoreStandaloneRenewalActor,
    async resolveSuccessorAssistant(input, { session, vibe64User }) {
      assert.equal(input.assistantSelection, undefined);
      assert.equal(session.sessionId, predecessorId);
      assert.equal(session.metadata.assistant_selection, serializeVibe64AssistantSelection(ASSISTANT_SELECTION));
      assert.deepEqual(vibe64User, { id: "resource-proof-owner", name: "Resource proof owner" });
      return { assistantSelection: ASSISTANT_SELECTION, assistantRouting: { mode: "senior", autoSave: true } };
    },
    setupRunner: {
      isRunning() {
        return false;
      },
      async startRenewal() {
        return { state: { status: "unconfigured" } };
      },
      async wait() {
        return { status: "unconfigured" };
      }
    },
    terminals: sessionTerminals
  });
  return {
    attachmentReleaseCallCount: () => attachmentReleaseCalls,
    commit,
    controller,
    env,
    predecessorId,
    predecessorResource,
    project,
    publications,
    resourceCalls,
    resources,
    runtime,
    runtimeDir,
    terminals
  };
}

async function requestAndConfirmRenewal(context, operationKey, signal) {
  await context.controller.requestSessionRenewalDraft(context.predecessorId, {
    operationKey,
    vibe64User: { id: "resource-proof-owner", name: "Resource proof owner" }
  });
  const review = await untilRenewalState(
    context,
    signal,
    (state) => state?.status === SESSION_RENEWAL_STATUS.REVIEW
  );
  await context.controller.confirmSessionRenewal(context.predecessorId, {
    expectedHash: review.draft.hash,
    expectedRevision: review.draft.revision,
    operationKey: review.operationKey,
    vibe64User: { id: "resource-proof-owner", name: "Resource proof owner" }
  });
  return review;
}

async function closeHarness(context) {
  await Promise.allSettled([
    context.resources.envCommands.closeAllForSession(context.predecessorId),
    context.resources.previewCommands.closeAllForSession(context.predecessorId),
    closeTerminalSessionsForNamespace(context.resources.assistantNamespace),
    closeTerminalSessionsForNamespace(context.resources.launchNamespace),
    context.terminals.close()
  ]);
}

test.after(() => configureVibe64Host(null));

// Measured on a test machine, run with its neighbours: about 6.6 s (the first real Git repo, clone and live terminals
// of the file), against the 10 s default.
test("completed renewal removes every predecessor process, command, attachment, and managed resource", {
  timeout: 20_000
}, async (t) => {
  await withTemporaryRoot(async (targetRoot) => {
    const context = await renewalHarness(targetRoot);
    const { predecessorId } = context;
    try {
      await context.runtime.store.writeConversationUserMessage(predecessorId, { text: "Configure calendar." });
      const integrationTurn = await context.runtime.store.writeConversationAssistantMessage(predecessorId, {
        text: '```vibe64-integration\n{"integrationId":"calendar"}\n```'
      });
      const integrationRequest = { turnId: integrationTurn.turnId, requestId: integrationTurn.integrationSetup.requestId };
      await context.runtime.store.completeIntegrationSetupRequest(predecessorId, {
        ...integrationRequest, configurationHash: "a".repeat(64), verifiedAt: "2026-09-11T08:00:00Z"
      });
      await requestAndConfirmRenewal(context, "renewal:actual-resource-success", t.signal);
      const completed = await untilRenewalState(
        context,
        t.signal,
        (state) => state?.status === SESSION_RENEWAL_STATUS.COMPLETED &&
          state?.maintenance?.status === "completed"
      );

      await assertLiveProcessesClosed(context.resources);
      assert.equal(await pathExists(context.resources.attachment.path), false);
      assert.equal(await pathExists(context.runtimeDir), false);
      assert.equal(await pathExists(context.predecessorResource), false);
      assert.equal(context.resourceCalls.length, 1);
      assert.equal(context.resourceCalls[0].sessionId, predecessorId);
      assert.equal(
        path.resolve(context.resourceCalls[0].sourceRoot),
        path.resolve(sourcePath(targetRoot, predecessorId))
      );
      const predecessor = await context.runtime.getSessionForRenewalWithoutSource(predecessorId);
      const successor = await context.runtime.getSessionWithoutSource(completed.commit.successorSessionId);
      assert.equal(predecessor.archived, true);
      assert.equal(predecessor.status, "archived");
      assert.equal(successor.status, "active");
      assert.equal(successor.metadata.renewed_from, predecessorId);
      const oldRequest = await context.runtime.store.readIntegrationSetupRequest(predecessorId, integrationRequest.turnId);
      assert.equal(oldRequest.outcome, "completed");
      assert.equal(oldRequest.continuation.status, "pending");
      const successorLog = await context.runtime.store.readConversationLog(successor.sessionId);
      assert.equal(successorLog.some((turn) => turn.integrationSetup), false,
        "Renewal carries the handover, not actionable predecessor integration requests.");
      await assert.rejects(context.runtime.store.claimIntegrationContinuation(successor.sessionId, {
        ...integrationRequest, continuationMessageId: oldRequest.continuationMessageId,
        engineId: "codex", threadId: "successor-thread"
      }), { code: "vibe64_integration_completion_changed" });

    } finally {
      await closeHarness(context);
    }
  });
});

// Measured on a test machine, run with its neighbours: about 6.9 s, against the 10 s default.
test("post-commit attachment release is idempotent when its first response is lost", {
  timeout: 20_000
}, async (t) => {
  await withTemporaryRoot(async (targetRoot) => {
    const context = await renewalHarness(targetRoot, {
      loseFirstAttachmentReleaseResponse: true
    });
    try {
      await requestAndConfirmRenewal(context, "renewal:attachment-response-loss", t.signal);
      const completed = await untilRenewalState(
        context,
        t.signal,
        (state) => state?.status === SESSION_RENEWAL_STATUS.COMPLETED &&
          state?.maintenance?.status === "completed"
      );

      assert.equal(context.attachmentReleaseCallCount(), 2);
      assert.equal(completed.maintenance.steps.attachmentsReleased, true);
      assert.equal(await pathExists(context.resources.attachment.path), false);
      await assertLiveProcessesClosed(context.resources);
      assert.equal(await pathExists(context.runtimeDir), false);
      assert.equal(await pathExists(context.predecessorResource), false);
      assert.equal(context.resourceCalls.length, 1);
    } finally {
      await closeHarness(context);
    }
  });
});

test("an injected pre-commit clone failure restores the predecessor, its attachment, and resource admission", async (t) => {
  await withTemporaryRoot(async (targetRoot) => {
    const context = await renewalHarness(targetRoot, {
      failSuccessorCreation: true
    });
    const { predecessorId } = context;
    try {
      await requestAndConfirmRenewal(context, "renewal:actual-resource-rollback", t.signal);
      const failed = await untilRenewalState(
        context,
        t.signal,
        (state) => state?.status === SESSION_RENEWAL_STATUS.FAILED
      );

      assert.equal(failed.error.code, "injected_successor_clone_failure");
      const predecessor = await context.runtime.getSessionWithoutSource(predecessorId);
      assert.equal(predecessor.status, "active");
      assert.notEqual(predecessor.archived, true);
      assert.equal(await pathExists(predecessor.metadata.source_path), true);
      await assertLiveProcessesClosed(context.resources);
      assert.equal(await pathExists(context.resources.attachment.path), true);
      assert.equal(
        await readFile(context.resources.attachment.path, "utf8"),
        "attachment owned by the predecessor\n"
      );
      assert.equal(await pathExists(context.runtimeDir), true);
      assert.equal(await pathExists(context.predecessorResource), true);
      assert.equal(context.resourceCalls.length, 0);

      await relaunchPredecessorResources(context, predecessor, targetRoot);

      const runtimeProof = JSON.parse(await readFile(
        path.join(context.runtimeDir, "runtime.json"),
        "utf8"
      ));
      assert.equal(runtimeProof.processState, "stopped");
      assert.ok(runtimeProof.processExitVerifiedAt);
    } finally {
      await closeHarness(context);
    }
  });
});

test("a renewal that failed at seeding is cancelled, discarding its hidden successor, and its original session archives", async (t) => {
  await withTemporaryRoot(async (targetRoot) => {
    const context = await renewalHarness(targetRoot, {
      seedError: Object.assign(new Error("Vibe64 session is reserved for an in-progress renewal."), {
        code: "vibe64_session_renewal_private"
      })
    });
    const { predecessorId } = context;
    try {
      const review = await requestAndConfirmRenewal(context, "renewal:cancel-then-archive", t.signal);
      const failed = await untilRenewalState(
        context,
        t.signal,
        (state) => state?.status === SESSION_RENEWAL_STATUS.FAILED
      );
      assert.equal(failed.stage, SESSION_RENEWAL_STAGE.SUCCESSOR_SEEDING);
      const successorId = failed.successor.sessionId;
      assert.equal((await context.runtime.getSessionForRenewalWithoutSource(successorId)).status, "renewal_pending");
      const archive = createSessionArchive({
        archivePreparation: prepareNothingForArchive,
        project: {
          async createRuntimeWithoutSource() { return context.runtime; },
          async releaseSessionResources() { return { ok: true }; }
        },
        publishSessionChanged: async () => null,
        setupRunner: { isRunning: () => false },
        terminals: {
          closeSessionTerminals: (...args) => context.terminals.closeSessionTerminals(...args),
          // This harness's project service has no output-target launch context to read.
          async removeOutputResultsForSession() {},
          removeSessionCommandHelpers: (...args) => context.terminals.removeSessionCommandHelpers(...args)
        }
      });

      const blocked = await archive.archiveSession(predecessorId, {});
      assert.equal(blocked.code, "vibe64_session_renewal_blocks_archive");
      assert.match(blocked.error, /Retry/u);
      assert.match(blocked.error, /Cancel renewal/u);

      const cancelled = await context.controller.cancelSessionRenewal(predecessorId, {
        operationKey: review.operationKey
      });
      assert.equal(cancelled.renewal.status, SESSION_RENEWAL_STATUS.CANCELLED);
      await assert.rejects(context.runtime.getSessionForRenewalWithoutSource(successorId), {
        code: "vibe64_session_not_found"
      });
      assert.equal((await context.runtime.getSessionWithoutSource(predecessorId)).status, "active");

      const archived = await archive.archiveSession(predecessorId, {});
      assert.equal(archived.ok, true, archived.error);
      assert.equal((await context.runtime.getSessionForRenewalWithoutSource(predecessorId)).archived, true);
    } finally {
      await closeHarness(context);
    }
  });
});
