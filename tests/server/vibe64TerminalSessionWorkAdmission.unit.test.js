import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import assert from "node:assert/strict";
import { createAssistantRoutingStore } from "../../packages/vibe64-core/src/server/assistantRoutingStore.js";
import { execFile } from "node:child_process";
import {
  access,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { closeControllerHarness, controllerHarness } from "../fixtures/opencodeController.js";
import { fixture as routingFixture } from "../fixtures/assistantRouting.js";
import { withUploadedAgentAttachment } from "../../packages/vibe64-terminals/src/server/codexAttachments.js";
import { runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { currentOsUser } from "../../packages/vibe64-core/src/server/osUserIdentity.js";
import { heldSessionCommitIdentity } from "../../packages/vibe64-execution/src/server/sessionCommitIdentity.js";

import {
  SESSION_SOURCE_PATH_AUTHORITY_MANAGED
} from "../../packages/vibe64-core/src/server/sessionSourcePath.js";
import {
  CODEX_APP_SERVER_PROVIDER_ID
} from "../../packages/vibe64-runtime/src/server/codexAppServerAgent.js";
import { CODEX_APP_SERVER_METADATA_SCHEMA_VERSION } from "@jskit-ai/assistant-core/server/codex-process";
import {
  VIBE64_CODEX_ATTACHMENTS_ROOT_ENV
} from "../../packages/vibe64-runtime/src/server/codexAttachmentPaths.js";
import {
  runVibe64AgentWriteExclusive,
  runVibe64RenewalAgentWriteExclusive
} from "../../packages/vibe64-runtime/src/server/agentWriteLock.js";
import {
  createVibe64SessionStore
} from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import {
  createService as createTerminalService
} from "../../packages/vibe64-terminals/src/server/service.js";
import { createServiceAgentConversations } from "../../packages/vibe64-terminals/src/server/serviceAgentConversations.js";
import { createServiceGoals } from "../../packages/vibe64-terminals/src/server/serviceGoals.js";
import { createProjectServices } from "../../packages/vibe64-terminals/src/server/projectServices.js";
import { terminalsServiceCollaborators } from "../fixtures/terminalsServiceCollaborators.js";
import {
  addGenesisStack,
  genesisPackageBinDirectory,
  initializeGenesisProject,
  inspectVibe64WorkspaceSetup,
  inspectGenesisSkills,
  syncGenesisSkills,
  vibe64ConversationInstructions
} from "../../packages/vibe64-genesis/src/server/index.js";
import process from "node:process";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { recordCodexSignInKind } from "../../packages/vibe64-core/src/server/codexAuthState.js";

// The server configures the Studio project context before any feature reads it. These tests' work carries no person,
// which only the standalone editor takes for its owner (actsAsWorkspaceOwner): this file is that editor.
configureStudioProjectContext({ env: process.env, runtimeProfile: { projectCatalogEnabled: false } });

const execFileAsync = promisify(execFile);
const CODEX_SELECTION = { engineId: "codex", agentId: "codex", modelProviderId: "openai",
  modelId: "gpt-6-sol", variantId: "high", catalogRevision: `sha256:${"a".repeat(64)}` };

function deferred() {
  let resolve;
  const promise = new Promise((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function agentWriteLockHarness({ holdFirst = false, secondValue = null } = {}) {
  // Like the session store, locks are keyed by name, so a different lock
  // (for example goal settings) can nest inside the agent-write lock. The
  // first and second attempts are the agent-write lock's: what takes the
  // session's repository lock first (workspace setup) holds agent-write inside it.
  const active = new Set();
  let attemptNumber = 0;
  const attempts = [];
  const firstEntered = deferred();
  const firstFinished = deferred();
  const releaseFirst = deferred();

  async function runSessionExclusive(sessionId, operationName, operation, options = {}) {
    if (operationName === "agent-write-mode") attemptNumber += 1;
    const currentAttempt = operationName === "agent-write-mode" ? attemptNumber : 0;
    attempts.push({
      operationName,
      sessionId,
      ...(Number(options.waitMs) > 0 ? { waitMs: Number(options.waitMs) } : {})
    });
    if (active.has(operationName)) {
      if (Number(options.waitMs) > 0) {
        await firstFinished.promise;
      } else {
        return {
          acquired: false,
          value: null
        };
      }
    }
    active.add(operationName);
    if (currentAttempt === 1) {
      firstEntered.resolve();
      if (holdFirst) {
        await releaseFirst.promise;
      }
    }
    try {
      return {
        acquired: true,
        value: currentAttempt === 2 && secondValue !== null
          ? secondValue
          : await operation()
      };
    } finally {
      active.delete(operationName);
      if (currentAttempt === 1) {
        firstFinished.resolve();
      }
    }
  }

  return {
    attempts,
    get held() { return active.size > 0; },
    firstEntered: firstEntered.promise,
    releaseFirst: releaseFirst.resolve,
    store: {
      runSessionExclusive,
      runSessionExclusiveForRenewal: runSessionExclusive
    }
  };
}

async function terminalServiceFixture(t, lock, {
  assistantSelection = null,
  codexAppServerProviderFactory,
  env = {},
  genesisTimeoutMs,
  inspectAgentSkills,
  logger = silentLogger,
  opencodeTerminalController = {},
  projectServices = null,
  publishSessionChanged = {},
  runCodexGitGatewayCommand
} = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-session-work-admission-"));
  // Registered before any fallible setup, so a failure in it leaves neither the folder nor a service behind.
  let service = null;
  t.after(async () => {
    await service?.close();
    await rm(root, { force: true, recursive: true });
  });
  const sourcePath = path.join(root, "managed", "sessions", "active", "session-1", "source");
  const projectContextRoot = path.join(root, "authority");
  const projectRuntimeRoot = path.join(root, "runtime");
  const attachmentRoot = path.join(root, "attachments");
  const codexToolHomeSource = path.join(root, "codex-home");
  await Promise.all([
    mkdir(sourcePath, { recursive: true }),
    mkdir(projectContextRoot, { recursive: true }),
    mkdir(projectRuntimeRoot, { recursive: true }),
    mkdir(path.join(codexToolHomeSource, ".codex"), { recursive: true })
  ]);
  await writeFile(path.join(codexToolHomeSource, ".codex", "auth.json"), JSON.stringify({ auth_mode: "apikey" }));
  // The editor recorded an API key sign-in, open to the team, when the owner signed in.
  await recordCodexSignInKind(path.join(root, "system"), "api-key");
  const session = {
    metadata: {
      ...(assistantSelection ? { assistant_selection: JSON.stringify(assistantSelection) } : {}),
      ...(assistantSelection?.engineId === "codex" ? { agent_identity_conversation_id: "pre-existing-thread" } : {}),
      repository_mode: "local_source",
      source_kind: "session_clone",
      source_path: sourcePath,
      source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
    },
    sessionId: "session-1",
    sessionRoot: path.join(projectRuntimeRoot, "sessions", "active", "session-1"),
    status: "active",
    workspaceSetup: {
      status: "unconfigured"
    }
  };
  const sessionStore = createVibe64SessionStore({
    logger,
    projectContextRoot,
    projectRuntimeRoot,
    projectSessionSourceRoot: path.join(root, "managed")
  });
  await sessionStore.createSession({
    metadata: session.metadata,
    runtimeKind: "genesis",
    sessionId: session.sessionId
  });
  const runtime = {
    async getSession() {
      return session;
    },
    getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    projectContextRoot,
    async resolvePromptEnvironment() { return {}; },
    stateRoot: projectRuntimeRoot,
    store: {
      ...sessionStore,
      ...lock.store,
      async writeMetadataValue(_sessionId, name, value) {
        await sessionStore.writeMetadataValue(_sessionId, name, value);
        session.metadata[name] = value;
        if (name === "workspace_setup") {
          session.workspaceSetup = JSON.parse(value);
        }
      }
    }
  };
  const project = {
    currentServiceDataRoot() {
      return path.join(root, "service-data");
    },
    createSessionStore() {
      return sessionStore;
    },
    createRuntime() {
      return runtime;
    },
    createRuntimeWithoutSource(options) { return this.createRuntime(options); },
    inspectWorkspaceSetup: inspectVibe64WorkspaceSetup,
    currentTargetRoot() {
      return projectContextRoot;
    },
    async projectExecutionEnvironment() {
      return {};
    },
    async readCurrentProject() {
      return {
        projectContextRoot,
        slug: "test-project"
      };
    },
    async readEnv() {
      return { ok: true, records: [] };
    },
    async readPreviewApplicationIdentities() {
      return { identities: [], ok: true };
    },
    async runInProjectContext(_context, operation) {
      return operation();
    },
    async saveEnvUserValues() {
      return { ok: true };
    }
  };
  service = createTerminalService(terminalsServiceCollaborators({
    ...(inspectAgentSkills ? { inspectAgentSkills } : {}),
    ...(genesisTimeoutMs ? { genesisTimeoutMs } : {}),
    logger,
    codexTerminalController: {
      codexAppServerProviderFactory,
      codexToolHomeRequired: false,
      codexToolHomeSource,
      codexAppServerProviderOptions: { systemRoot: path.join(root, "system") }
    },
    env: {
      [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: attachmentRoot,
      VIBE64_AGENT_RUNTIME_DIR: path.join(root, "agent-runtimes"),
      VIBE64_SYSTEM_ROOT: path.join(root, "system"),
      VIBE64_RUNTIME_NAMESPACE: "test",
      VIBE64_WORKSPACE: "test",
      ...env
    },
    project,
    opencodeTerminalController,
    projectServices,
    publishSessionChanged,
    runCodexGitGatewayCommand
  }));
  return {
    attachmentRoot,
    project,
    root,
    runtime,
    service,
    session
  };
}

// Skills an older Genesis synced: Genesis serves every project its own skills, so the only Genesis
// that serves other ones is Genesis's own source, which stands in for that older release while it
// syncs the project, then goes. The project keeps the older genesis-project skill as managed. A Genesis
// never downgrades copies a newer one recorded writing (the manifest's genesisVersion), so the
// project's copies first read as written before Genesis recorded its release. Genesis's init ignores
// its own copies, a local cache inspection reports apart (`ignored: "stale"`); a project that still
// commits them (`tracked`) has an outdated source copy instead.
async function outdatedSkillFixture(projectRoot, { tracked = false } = {}) {
  await execFileAsync("git", ["init", "--quiet"], { cwd: projectRoot });
  await initializeGenesisProject({ projectRoot });
  const skillPath = path.join(projectRoot, ".agents/skills/genesis-project/SKILL.md");
  const expected = await readFile(skillPath, "utf8");
  const original = `${expected}\nGuidance from an older Genesis.\n`;
  const manifestPath = path.join(projectRoot, ".agents/skills/.genesis-managed.json");
  const { genesisVersion: _written, ...unrecorded } = JSON.parse(await readFile(manifestPath, "utf8"));
  await writeFile(manifestPath, `${JSON.stringify(unrecorded, null, 2)}\n`);
  const olderSkills = path.join(projectRoot, "skills");
  await cp(path.join(genesisPackageBinDirectory(), "../genesis-compiler/skills"), olderSkills, { recursive: true });
  await writeFile(path.join(olderSkills, "genesis-project/SKILL.md"), original);
  await writeFile(path.join(projectRoot, "package.json"), JSON.stringify({ name: "genesis-compiler", version: "0.0.0-fixture" }));
  await syncGenesisSkills({ projectRoot });
  await rm(olderSkills, { recursive: true });
  await rm(path.join(projectRoot, "package.json"));
  assert.equal(await readFile(skillPath, "utf8"), original);
  if (tracked) await execFileAsync("git", ["add", "--force", "--", ".agents/skills/genesis-project/SKILL.md"], { cwd: projectRoot });
  const { status, ignored } = await inspectGenesisSkills({ projectRoot });
  assert.deepEqual({ status, ignored }, tracked ? { status: "outdated", ignored: "current" } : { status: "current", ignored: "stale" });
  return { skillPath, original, expected };
}

// A project-installed Stack package whose selected technology skill its installed copy lacks: the
// one Agent Skill a project's own packages supply, which preparing the workspace reinstalls.
async function missingStackSkillFixture(projectRoot) {
  await execFileAsync("git", ["init", "--quiet"], { cwd: projectRoot });
  await initializeGenesisProject({ projectRoot });
  const stackPackage = path.join(projectRoot, "node_modules/example-skill-stack");
  await mkdir(path.join(stackPackage, "stacks/pieces"), { recursive: true });
  await mkdir(path.join(stackPackage, "skills/example-framework"), { recursive: true });
  await writeFile(path.join(stackPackage, "package.json"), JSON.stringify({
    name: "example-skill-stack", version: "0.0.0-fixture", genesis: { stackPieces: "stacks/pieces" }
  }));
  await writeFile(path.join(stackPackage, "stacks/pieces/example-framework.md"), [
    "# Stack piece: example-framework", "", "## Description", "", "A framework whose package supplies its Agent Skill.", "",
    "## Requires", "", "- Nothing.", "", "## Skill", "", "- Package: `example-skill-stack`", "- Path: `skills/example-framework`", ""
  ].join("\n"));
  await writeFile(path.join(stackPackage, "skills/example-framework/SKILL.md"), [
    "---", "name: example-framework", "description: A framework skill its Stack package supplies.", "---", "", "# Example framework", ""
  ].join("\n"));
  await writeFile(path.join(projectRoot, "genesis/stack.md"),
    "# Stack\n\n## Stack packages\n- `example-skill-stack`\n\n## Components\n- `example-framework`\n");
  await syncGenesisSkills({ projectRoot });
  const skillPath = path.join(projectRoot, ".agents/skills/example-framework/SKILL.md");
  const original = await readFile(skillPath, "utf8");
  await rm(path.join(stackPackage, "skills"), { recursive: true });
  return { skillPath, original, stackPackage };
}

test("native replacement uses the service's write lock and access gate without starting inference", async (t) => {
  const lock = agentWriteLockHarness();
  const selection = { engineId: "opencode", agentId: "build", modelProviderId: "deepseek", modelId: "deepseek-chat",
    variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` };
  const f = await terminalServiceFixture(t, lock, { assistantSelection: selection,
    opencodeTerminalController: { createServerProcess() { throw new Error("Replacement must not start inference."); } } });
  for (const [key, value] of Object.entries({ opencode_conversation_id: "ses_predecessor", agent_identity_provider: "opencode",
    agent_identity_conversation_id: "ses_predecessor", agent_identity_workdir: f.session.metadata.source_path })) {
    await f.runtime.store.writeMetadataValue("session-1", key, value);
  }
  const remove = f.runtime.store.deleteMetadataValue;
  f.runtime.store.deleteMetadataValue = async (id, key) => { await remove(id, key); delete f.session.metadata[key]; };
  // Access is checked with the goal and native work, before the replacement takes the lock for its switch.
  f.service.configureAssistantRuntime({ readAssistantAccess: async () => {
    assert.equal(lock.held, false); return { available: true, ownerOnly: false };
  } });
  const input = { operationId: "replacement-one", expectedConversationId: "ses_predecessor", handover: "Continue the saved task." };
  const result = await f.service.replaceAgentConversation("session-1", input, { runtime: f.runtime });
  assert.equal(result.replacement.status, "ready");
  assert.equal(await f.runtime.store.readMetadataValue("session-1", "opencode_conversation_id"), "");
  assert.equal(f.session.metadata.source_path, result.replacement.previous.workdir);
  assert.equal(lock.held, false);
  assert.equal((await f.service.replaceAgentConversation("session-1", input, { runtime: f.runtime })).replacement.status, "ready");
});

test("native replacement rejects active work and pending routing before changing bindings", async (t) => {
  const lock = agentWriteLockHarness();
  const f = await terminalServiceFixture(t, lock, { assistantSelection: CODEX_SELECTION });
  const input = { operationId: "replace", expectedConversationId: "pre-existing-thread", handover: "Saved task" };
  f.session.agentRuns = [{ id: "run", state: "active" }];
  await assert.rejects(f.service.replaceAgentConversation("session-1", input, { runtime: f.runtime }), /idle, open session/);
  f.session.agentRuns = [];
  f.session.metadata.assistant_routing_request = JSON.stringify({ schemaVersion: 8, status: "working", delivery: "routing" });
  await assert.rejects(f.service.replaceAgentConversation("session-1", input, { runtime: f.runtime }), /pending routing/);
  assert.equal(f.session.metadata.agent_identity_conversation_id, "pre-existing-thread");
  assert.equal(f.session.metadata.assistant_changeover, undefined);
});

// 16 Dec 2026: a message's Retry found its screenshots gone before anything reached the AI, and its request held the
// chat, so Zap refused "Finish pending routing and helper cleanup first." until a restart.
test("a request refused for a missing attachment does not hold back replacing the conversation", async (t) => {
  const routed = await routingFixture(t, { mode: "senior" });
  const request = { messageId: "request-1", message: "Look at these screenshots.", submissionKind: "send" };
  routed.failAdmission();
  await assert.rejects(routed.service.send("session-1", request, routed.context), /Lost admission response/);
  routed.failAdmission(false);
  routed.agent.inspectMessageAdmission = async () => ({ admission: "not-admitted" });
  const env = { [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: path.join(routed.root, "attachments") };
  // A project's request context names the project the attachment belongs to, as the server's requests do.
  const missing = await runWithProjectRequestContext({ slug: "fixture" }, () => withUploadedAgentAttachment(routed.root, "session-1",
    "11111111-1111-4111-8111-111111111111", async () => assert.fail("the attachment is gone"), { env })).catch((error) => error);
  await assert.rejects(routed.service.send("session-1", request, { ...routed.context,
    onPromptSending: async () => { throw missing; } }), { code: "vibe64_agent_attachment_missing" });

  const lock = agentWriteLockHarness();
  const selection = { engineId: "opencode", agentId: "build", modelProviderId: "deepseek", modelId: "deepseek-chat",
    variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` };
  const f = await terminalServiceFixture(t, lock, { assistantSelection: selection,
    opencodeTerminalController: { createServerProcess() { throw new Error("Replacement must not start inference."); } } });
  for (const [key, value] of Object.entries({ opencode_conversation_id: "ses_predecessor", agent_identity_provider: "opencode",
    agent_identity_conversation_id: "ses_predecessor", agent_identity_workdir: f.session.metadata.source_path })) {
    await f.runtime.store.writeMetadataValue("session-1", key, value);
  }
  f.session.metadata.assistant_routing_request = routed.metadata.assistant_routing_request;
  const remove = f.runtime.store.deleteMetadataValue;
  f.runtime.store.deleteMetadataValue = async (id, key) => { await remove(id, key); delete f.session.metadata[key]; };
  f.service.configureAssistantRuntime({ readAssistantAccess: async () => ({ available: true, ownerOnly: false }) });
  const input = { operationId: "replace-after-missing", expectedConversationId: "ses_predecessor", handover: "Continue." };
  assert.equal((await f.service.replaceAgentConversation("session-1", input, { runtime: f.runtime })).replacement.status, "ready");
});

test("zap replaces the native conversation with a one-line handover, once per operation", async (t) => {
  const lock = agentWriteLockHarness();
  const selection = { engineId: "opencode", agentId: "build", modelProviderId: "deepseek", modelId: "deepseek-chat",
    variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` };
  const f = await terminalServiceFixture(t, lock, { assistantSelection: selection,
    opencodeTerminalController: { createServerProcess() { throw new Error("Zap must not start inference."); } } });
  const remove = f.runtime.store.deleteMetadataValue;
  f.runtime.store.deleteMetadataValue = async (id, key) => { await remove(id, key); delete f.session.metadata[key]; };
  f.service.configureAssistantRuntime({ readAssistantAccess: async () => ({ available: true, ownerOnly: false }) });
  // No native conversation yet: nothing to zap, nothing written.
  const before = { ...f.session.metadata };
  assert.deepEqual(await f.service.zapAgentConversation("session-1", { operationId: "zap-empty" }, { runtime: f.runtime }),
    { ok: true, zapped: false });
  assert.deepEqual(f.session.metadata, before);
  for (const [key, value] of Object.entries({ opencode_conversation_id: "ses_predecessor", agent_identity_provider: "opencode",
    agent_identity_conversation_id: "ses_predecessor", agent_identity_workdir: f.session.metadata.source_path })) {
    await f.runtime.store.writeMetadataValue("session-1", key, value);
  }
  const zapped = await f.service.zapAgentConversation("session-1", { operationId: "zap-one" }, { runtime: f.runtime });
  assert.equal(zapped.zapped, true);
  assert.equal(zapped.replacement.status, "ready");
  assert.equal(zapped.replacement.previous.conversationId, "ses_predecessor");
  const saved = JSON.parse(f.session.metadata.assistant_changeover).replacement;
  assert.match(saved.handover, /^Context was reset at \d{4}-\d\d-\d\dT.*; the chat above is history you can't see\.$/u);
  // The chat's saved history keeps a notice at the zap, with its time, so it is there after a reload.
  const notices = async () => (await f.runtime.store.readConversationLog("session-1"))
    .flatMap((turn) => turn.messages).filter((message) => message.role === "system").map((message) => message.text);
  const clock = `${new Date(saved.handover.slice(21, saved.handover.indexOf(";"))).toISOString().slice(11, 16)} UTC`;
  assert.equal((await notices()).length, 1);
  assert.match((await notices())[0], new RegExp(`^Context zapped at \\w{3} \\d{1,2}, ${clock}; the AI starts a fresh conversation`, "u"));
  // Its time is a field too, so the chat highlights it on the viewer's own clock.
  const [zapTurn] = (await f.runtime.store.readConversationLog("session-1")).filter((turn) => turn.metadata?.vibe64ContextZap);
  assert.deepEqual(zapTurn.metadata.vibe64ContextZap, { at: saved.handover.slice(21, saved.handover.indexOf(";")) });
  // The retry returns the same replacement and writes nothing.
  const changeover = f.session.metadata.assistant_changeover;
  const write = f.runtime.store.writeMetadataValue;
  let writes = 0;
  f.runtime.store.writeMetadataValue = async (...args) => { writes += 1; return write(...args); };
  const retried = await f.service.zapAgentConversation("session-1", { operationId: "zap-one" }, { runtime: f.runtime });
  assert.deepEqual(retried, { ok: true, zapped: true, replacement: saved });
  assert.equal(writes, 0);
  assert.equal(f.session.metadata.assistant_changeover, changeover);
  // Zapping again before the next message (the dialog reopened, a new operation) finds the context already reset.
  const again = await f.service.zapAgentConversation("session-1", { operationId: "zap-two" }, { runtime: f.runtime });
  assert.deepEqual(again, { ok: true, zapped: true, replacement: saved });
  assert.equal(writes, 0);
  assert.equal((await notices()).length, 1, "a retry or a second zap adds no notice");
  assert.equal(lock.held, false);
});

test("zap keeps the replacement's refusals and requires an operation id", async (t) => {
  const lock = agentWriteLockHarness();
  const f = await terminalServiceFixture(t, lock, { assistantSelection: CODEX_SELECTION });
  for (const input of [{}, { operationId: "" }, { operationId: "x".repeat(201) }]) {
    await assert.rejects(f.service.zapAgentConversation("session-1", input, { runtime: f.runtime }),
      (error) => error.status === 400 && /operation id/u.test(error.message));
  }
  f.session.agentRuns = [{ id: "run", state: "active" }];
  await assert.rejects(f.service.zapAgentConversation("session-1", { operationId: "zap" }, { runtime: f.runtime }),
    /idle, open session/);
  assert.equal(f.session.metadata.agent_identity_conversation_id, "pre-existing-thread");
  assert.equal(f.session.metadata.assistant_changeover, undefined);
});

// Support case #89 (16 Dec 2026): a Junior goal's pin, left active after its native goal was replaced and finished.
const STALE_GOAL_PIN = Object.freeze({
  objective: "Smash all pending items!",
  status: "active",
  workflowEngineId: "claude",
  mode: "junior",
  selection: { engineId: "claude", agentId: "claude", modelProviderId: "anthropic", modelId: "haiku", variantId: "" }
});
const ENDED_GOAL_INTENT = JSON.stringify({ version: 1, id: "intent-89", active: false });

test("zap settles a routed goal pin its native goal no longer holds, then goes on", async (t) => {
  const lock = agentWriteLockHarness();
  const selection = { engineId: "opencode", agentId: "build", modelProviderId: "deepseek", modelId: "deepseek-chat",
    variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` };
  // #89's pin, its Junior goal on this session's OpenCode model: the goal read selects the pin's AI.
  const pin = { ...STALE_GOAL_PIN, workflowEngineId: "opencode", selection };
  const f = await terminalServiceFixture(t, lock, { assistantSelection: selection,
    opencodeTerminalController: { createServerProcess() { throw new Error("Zap must not start inference."); } } });
  const remove = f.runtime.store.deleteMetadataValue;
  f.runtime.store.deleteMetadataValue = async (id, key) => { await remove(id, key); delete f.session.metadata[key]; };
  f.service.configureAssistantRuntime({ readAssistantAccess: async () => ({ available: true, ownerOnly: false }) });
  for (const [key, value] of Object.entries({ opencode_conversation_id: "ses_predecessor", agent_identity_provider: "opencode",
    agent_identity_conversation_id: "ses_predecessor", agent_identity_workdir: f.session.metadata.source_path,
    assistant_routing_goal: JSON.stringify(pin), assistant_goal_intent: ENDED_GOAL_INTENT })) {
    await f.runtime.store.writeMetadataValue("session-1", key, value);
  }
  // The pin's AI (the goal read's engine) has no goals, so nothing can finish the pin: Zap ends it and replaces the
  // conversation.
  const zapped = await f.service.zapAgentConversation("session-1", { operationId: "zap-89" }, { runtime: f.runtime });
  assert.equal(zapped.zapped, true);
  assert.equal(zapped.replacement.status, "ready");
  assert.deepEqual(JSON.parse(f.session.metadata.assistant_routing_goal), { ...pin, status: "cancelled" });
  assert.equal(lock.held, false);
});

test("replacing the conversation settles the routed goal pin from the native goal's read before its refusals", async () => {
  const metadata = {};
  const session = { sessionId: "session-1", status: "active", metadata };
  const context = {
    session,
    runtime: {
      store: {
        async writeMetadataValue(_sessionId, name, value) { metadata[name] = value; },
        async listSessionConversations() { return []; }
      },
      async getSessionWithoutSource(sessionId) { return { sessionId, metadata: { ...metadata } }; }
    }
  };
  const assistantContext = { assistantSessionOptions: async () => ({ ...context, session: { ...session, metadata: { ...metadata } } }) };
  const goals = createServiceGoals({
    state: { lifecycle: {}, trackShutdownWork() {} },
    logger: silentLogger,
    assistantContext,
    publishAgentSessionChanged: async () => {}
  });
  let nativeGoal;
  const conversations = createServiceAgentConversations({
    sessionAccess: { runMainAgentWrite: (_sessionId, _options, operation) => operation(context) },
    assistantContext,
    publishAgentSessionChanged: async () => {},
    sessionAgent: {
      async requireAssistantAccess() {},
      async readGoal() { return nativeGoal; },
      // Past the goal checks: the native work check comes next.
      async sessionState() { throw new Error("Reached the native work check."); }
    },
    workspaceSetup: { isRunning: () => false },
    settleGoal: goals.applyAgentGoalReadResult
  });
  const replace = () => conversations.replaceAgentConversation("session-1", { operationId: "replace" });
  const replaced = { status: "available", goal: { objective: "Complete your assigned items and report back.", status: "complete" } };
  const reset = (intent) => {
    metadata.assistant_routing_goal = JSON.stringify(STALE_GOAL_PIN);
    metadata.assistant_goal_intent = intent;
  };

  // #89: the native goal was replaced by another, finished one; the pin is cancelled and the replacement goes on.
  reset(ENDED_GOAL_INTENT);
  nativeGoal = replaced;
  await assert.rejects(replace(), /Reached the native work check/u);
  assert.equal(JSON.parse(metadata.assistant_routing_goal).status, "cancelled");
  // A Set still waiting for its pin keeps it, and the routed goal refuses.
  reset(JSON.stringify({ version: 1, id: "intent-set", active: true, pending: { action: "set" } }));
  await assert.rejects(replace(), /Finish the routed goal first\./u);
  assert.equal(JSON.parse(metadata.assistant_routing_goal).status, "active");
  // The live pinned goal still refuses.
  reset(ENDED_GOAL_INTENT);
  nativeGoal = { status: "available", goal: { objective: STALE_GOAL_PIN.objective, status: "active" } };
  await assert.rejects(replace(), /Finish the native goal before replacing its conversation\./u);
  assert.equal(JSON.parse(metadata.assistant_routing_goal).status, "active");
  // A goal that couldn't be read says so, and leaves the pin.
  nativeGoal = { status: "unavailable", goal: null, error: "The AI's connection is closed." };
  await assert.rejects(replace(), /The goal couldn't be read: The AI's connection is closed\./u);
  assert.equal(JSON.parse(metadata.assistant_routing_goal).status, "active");
  // One that says nothing says that, never its bare status.
  nativeGoal = { status: "unavailable", goal: null };
  await assert.rejects(replace(), /The goal couldn't be read: its AI didn't say why\. Try again\./u);
  nativeGoal = null;
  await assert.rejects(replace(), /The goal couldn't be read: its AI didn't say why\. Try again\./u);
});

test("native retirement refuses a current open binding and requires the preservation callback", async (t) => {
  const lock = agentWriteLockHarness();
  const f = await terminalServiceFixture(t, lock, { assistantSelection: CODEX_SELECTION });
  await f.runtime.store.writeMetadataValue("session-1", "codex_conversation_id", "pre-existing-thread");
  const input = { engineId: "codex", conversationId: "pre-existing-thread" };
  await assert.rejects(f.service.retireAgentConversationHistory("session-1", input, { runtime: f.runtime }), /callback/);
  await assert.rejects(f.service.retireAgentConversationHistory("session-1", input, { runtime: f.runtime,
    beforeDelete: () => { throw new Error("Current binding must never reach deletion."); } }), /not an archived binding or accepted predecessor/);
  assert.deepEqual(await f.service.listAgentConversationStorage("session-1", { runtime: f.runtime }), []);
});

test("native storage discovers and retires an archived native-only chat through the proven saved scope", async (t) => {
  const lock = agentWriteLockHarness();
  const selection = { engineId: "opencode", agentId: "build", modelProviderId: "deepseek", modelId: "deepseek-chat",
    variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` };
  const ids = new Set(["ses_original", "ses_nativeonly"]);
  let workdir;
  let preserved = false;
  const f = await terminalServiceFixture(t, lock, { assistantSelection: selection, opencodeTerminalController: {
    createServerProcess: async () => ({
      client: { health: async () => ({ healthy: true }), forDirectory() { return this; }, sessionStatus: async () => ({ type: "idle" }),
        deleteSession: async (id) => { assert.equal(preserved, true); ids.delete(id); },
        readConversationStorage: async (id) => {
          if (!ids.has(id)) throw Object.assign(new Error("missing"), { statusCode: 404 });
          return { id, directory: workdir, time: { updated: 1 } };
        },
        listConversationsForDirectory: async (directory) => { assert.equal(directory, workdir); return [...ids].map((id) => ({ id, directory: workdir })); },
        listConversationChildren: async () => [],
        readConversationStoragePage: async (id) => ({ nextCursor: null, data: [{
          info: { id: "msg_nativeuser", sessionID: id, role: "user" },
          parts: [{ type: "text", text: "Native-only question" }]
        }] }) },
      stop: async () => ({ exited: true })
    })
  } });
  workdir = f.session.metadata.source_path;
  await f.runtime.store.writeMetadataValue("session-1", "opencode_conversation_id", "ses_original");
  await f.runtime.store.writeStatus("session-1", "archived");
  await f.runtime.store.publishSessionArchive("session-1");
  await rm(workdir, { recursive: true });
  const inventory = await f.service.scanAgentConversationStorage("session-1", { runtime: f.runtime });
  assert.equal(inventory.scopes.length, 1);
  const candidate = inventory.conversations.find((row) => row.conversationId === "ses_nativeonly");
  assert.equal(candidate.tracked, false);
  assert.equal(inventory.conversations.find((row) => row.conversationId === "ses_original").tracked, true);
  const result = await f.service.retireAgentConversationHistory("session-1", candidate, { runtime: f.runtime,
    beforeDelete: async ({ archived, session, conversations, exportConversation, publishArtifacts }) => {
      assert.equal(archived, true);
      assert.equal(session.status, "archived");
      assert.deepEqual(conversations.map((row) => row.conversationId), ["ses_nativeonly"]);
      const records = [];
      await exportConversation("ses_nativeonly", async (record) => records.push(...record.text));
      const sourcePath = path.join(f.root, "native-text-staging.jsonl");
      await writeFile(sourcePath, records.map(JSON.stringify).join("\n") + "\n");
      await publishArtifacts([{ relativePath: "native/ses_nativeonly.chat.jsonl", sourcePath }]);
      assert.match(await f.runtime.store.readArtifact("session-1", "native/ses_nativeonly.chat.jsonl"), /Native-only question/);
      preserved = true;
      return { preserved: true, exclusive: true };
    } });
  assert.equal(result.ok, true);
  assert.deepEqual([...ids], ["ses_original"]);
});

test("an archive's retirement covers its temporary chats and AI tasks through their saved bindings and keeps their records", async (t) => {
  const lock = agentWriteLockHarness();
  const selection = { engineId: "opencode", agentId: "build", modelProviderId: "deepseek", modelId: "deepseek-chat",
    variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` };
  const ids = new Set(["ses_original", "ses_chat", "ses_task"]);
  let workdir;
  const f = await terminalServiceFixture(t, lock, { assistantSelection: selection, opencodeTerminalController: {
    createServerProcess: async () => ({
      client: { health: async () => ({ healthy: true }), forDirectory() { return this; }, sessionStatus: async () => ({ type: "idle" }),
        deleteSession: async (id) => { ids.delete(id); },
        readConversationStorage: async (id) => {
          if (!ids.has(id)) throw Object.assign(new Error("missing"), { statusCode: 404 });
          return { id, directory: workdir, time: { updated: 1 } };
        },
        listConversationsForDirectory: async () => [...ids].map((id) => ({ id, directory: workdir })),
        listConversationChildren: async () => [],
        readConversationStoragePage: async (id) => ({ nextCursor: null, data: [{
          info: { id: "msg_nativeuser", sessionID: id, role: "user" }, parts: [{ type: "text", text: "A temporary question" }]
        }] }) },
      stop: async () => ({ exited: true })
    })
  } });
  workdir = f.session.metadata.source_path;
  await f.runtime.store.writeMetadataValue("session-1", "opencode_conversation_id", "ses_original");
  await f.runtime.store.writeSessionConversation("session-1", "chat", { title: "Temporary 1", providerConversationId: "ses_chat",
    assistantSelection: selection });
  await f.runtime.store.writeSessionConversation("session-1", "task", { providerConversationId: "ses_task", assistantSelection: selection,
    task: { kind: "update", phase: "done" } });
  await f.runtime.store.writeStatus("session-1", "archived");
  await f.runtime.store.publishSessionArchive("session-1");
  await rm(workdir, { recursive: true });
  const listed = await f.service.listAgentConversationStorage("session-1", { runtime: f.runtime });
  assert.deepEqual(listed.map(({ conversationId }) => conversationId).sort(), ["ses_chat", "ses_original", "ses_task"]);
  assert.ok(listed.every((binding) => binding.workdir === workdir && binding.retired === false));
  // The host's scan in the open archive tracks them as saved bindings, not native-only discoveries.
  const inventory = await f.runtime.store.withArchivedSession("session-1", (session) =>
    f.service.scanAgentConversationStorage("session-1", { runtime: f.runtime, session }));
  assert.equal(inventory.scopes.length, 1);
  assert.deepEqual(inventory.conversations.map((row) => [row.conversationId, row.tracked]).sort(),
    [["ses_chat", true], ["ses_original", true], ["ses_task", true]]);
  const preserve = async ({ archived, conversations, exportConversation }) => {
    assert.equal(archived, true);
    for (const { conversationId } of conversations) await exportConversation(conversationId, async () => {});
    return { preserved: true, exclusive: true };
  };
  for (const conversationId of ["ses_chat", "ses_task"]) {
    assert.equal((await f.service.retireAgentConversationHistory("session-1", { engineId: "opencode", conversationId },
      { runtime: f.runtime, beforeDelete: preserve })).ok, true);
  }
  assert.deepEqual([...ids], ["ses_original"]);
  // Their saved history stays with the archive.
  assert.deepEqual(await f.runtime.store.withArchivedSession("session-1", (session) =>
    session.conversations.map((record) => record.conversationId).sort()), ["chat", "task"]);
});

test("native retirement reads no archive to learn its status, and works inside the archive its host opened", async (t) => {
  const lock = agentWriteLockHarness();
  const selection = { engineId: "opencode", agentId: "build", modelProviderId: "deepseek", modelId: "deepseek-chat",
    variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` };
  const ids = new Set(["ses_original", "ses_first", "ses_second"]);
  let workdir;
  const f = await terminalServiceFixture(t, lock, { assistantSelection: selection, opencodeTerminalController: {
    createServerProcess: async () => ({
      client: { health: async () => ({ healthy: true }), forDirectory() { return this; }, sessionStatus: async () => ({ type: "idle" }),
        deleteSession: async (id) => { ids.delete(id); },
        readConversationStorage: async (id) => {
          if (!ids.has(id)) throw Object.assign(new Error("missing"), { statusCode: 404 });
          return { id, directory: workdir, time: { updated: 1 } };
        },
        listConversationsForDirectory: async () => [...ids].map((id) => ({ id, directory: workdir })),
        listConversationChildren: async () => [],
        readConversationStoragePage: async (id) => ({ nextCursor: null, data: [{
          info: { id: "msg_nativeuser", sessionID: id, role: "user" }, parts: [{ type: "text", text: "Native-only question" }]
        }] }) },
      stop: async () => ({ exited: true })
    })
  } });
  workdir = f.session.metadata.source_path;
  await f.runtime.store.writeMetadataValue("session-1", "opencode_conversation_id", "ses_original");
  await f.runtime.store.writeStatus("session-1", "archived");
  await f.runtime.store.publishSessionArchive("session-1");
  await rm(workdir, { recursive: true });
  const preserve = (id) => async ({ archived, conversations, exportConversation, publishArtifacts }) => {
    assert.equal(archived, true);
    assert.deepEqual(conversations.map((row) => row.conversationId), [id]);
    const records = [];
    await exportConversation(id, async (record) => records.push(...record.text));
    const sourcePath = path.join(f.root, `${id}.jsonl`);
    await writeFile(sourcePath, records.map(JSON.stringify).join("\n") + "\n");
    await publishArtifacts([{ relativePath: `native/${id}.chat.jsonl`, sourcePath }]);
    return { preserved: true, exclusive: true };
  };
  const inventory = await f.service.scanAgentConversationStorage("session-1", { runtime: f.runtime });
  const candidate = (id) => inventory.conversations.find((row) => row.conversationId === id);
  const { readSession, withArchivedSession } = f.runtime.store;
  let reads = 0;
  let opened = 0;
  f.runtime.store.readSession = async (...args) => { reads += 1; return readSession(...args); };
  f.runtime.store.withArchivedSession = async (...args) => { opened += 1; return withArchivedSession(...args); };
  // On its own, retirement opens the archive once and never reads it whole first.
  assert.equal((await f.service.retireAgentConversationHistory("session-1", candidate("ses_first"),
    { runtime: f.runtime, beforeDelete: preserve("ses_first") })).ok, true);
  assert.deepEqual({ reads, opened }, { reads: 0, opened: 1 });
  // Inside the host's open archive it opens nothing more.
  const result = await f.runtime.store.withArchivedSession("session-1", (session, archive) =>
    f.service.retireAgentConversationHistory("session-1", candidate("ses_second"), { runtime: f.runtime,
      archivedSession: { session, publishArtifacts: archive.publishArtifacts }, beforeDelete: preserve("ses_second") }));
  assert.equal(result.ok, true);
  assert.deepEqual({ reads, opened }, { reads: 0, opened: 2 });
  assert.deepEqual([...ids], ["ses_original"]);
  assert.match(await f.runtime.store.readArtifact("session-1", "native/ses_second.chat.jsonl"), /Native-only question/u);
});

for (const [kind, tracked] of [["main", false], ["temporary", false], ["goal", false], ["main", true]]) test(`${kind} assistant work refreshes ${tracked ? "tracked" : "ignored"} Genesis skill copies under both write locks and preserves the project's own skills`, async (t) => {
  const provider = kind === "temporary" ? await controllerHarness({
    withCommandBoundary: true,
    beforePrompt() { throw new Error("This fixture does not perform inference."); }
  }) : null;
  if (provider) t.after(() => closeControllerHarness(provider));
  const lock = agentWriteLockHarness();
  const events = [];
  const { service, session, project, runtime, root } = await terminalServiceFixture(t, lock, {
    ...(kind === "goal" ? { assistantSelection: {
      engineId: "opencode", agentId: "build", modelProviderId: "opencode", modelId: "big-pickle",
      variantId: "", catalogRevision: `sha256:${"a".repeat(64)}`
    } } : {}),
    opencodeTerminalController: provider?.controllerOptions || {
      createServerProcess() { throw new Error("The test does not start an AI provider."); }
    },
    publishSessionChanged: { agentTerminal: async (_sessionId, event) => events.push(event) }
  });
  if (provider) {
    session.metadata.assistant_selection = provider.session.metadata.assistant_selection;
    const selection = { ...JSON.parse(session.metadata.assistant_selection), selectionSource: "explicit" };
    await createAssistantRoutingStore({ systemRoot: path.join(root, "system") }).write({ owner: { senior: selection, junior: selection }, nonOwner: {} }, 0);
    service.configureAssistantRuntime({
      readAssistantAccess: async () => ({ available: true, ownerOnly: false, connectionIdentity: "shared-deepseek" }),
      resolveConnection: provider.controllerOptions.resolveConnection,
      listConnections: provider.controllerOptions.listConnections
    });
    runtime.renderPrompt = async (_sessionId, input) => ({ prompt: input.request });
    await service.createTemporaryConversation(session.sessionId, {
      conversationId: "temporary",
      assistantRouting: { mode: "junior" }
    });
  }
  const projectRoot = session.metadata.source_path;
  const { skillPath, expected } = await outdatedSkillFixture(projectRoot, { tracked });
  const pluginPath = path.join(projectRoot, ".opencode/plugins/genesis-project-guidance.js");
  const expectedPlugin = await readFile(pluginPath, "utf8");
  await writeFile(pluginPath, "// Outdated generated adapter\n");
  const claudePath = path.join(projectRoot, ".claude/settings.json");
  const expectedClaude = await readFile(claudePath, "utf8");
  await rm(claudePath);
  // Genesis's own copies are always Genesis's, so an edited one is replaced; a project names its own skills
  // otherwise, and Genesis never touches those.
  const editedPath = path.join(projectRoot, ".agents/skills/genesis-program/SKILL.md");
  const expectedEdited = await readFile(editedPath, "utf8");
  await writeFile(editedPath, `${expectedEdited}\nAn edit Genesis replaces.\n`);
  const customPath = path.join(projectRoot, ".agents/skills/shop-checkout/SKILL.md");
  const custom = "---\nname: shop-checkout\ndescription: The project's own checkout rules.\n---\n\nKeep the project's custom rule.\n";
  await mkdir(path.dirname(customPath), { recursive: true });
  await writeFile(customPath, custom);
  let sourceWrites = 0;
  let refreshedInsideLocks = false;
  project.runProjectSourceExclusive = async (operation, options) => {
    assert.equal(lock.held, true);
    assert.equal(options.operation, "sync-agent-skills");
    sourceWrites += 1;
    const result = await operation();
    refreshedInsideLocks = lock.held && await readFile(skillPath, "utf8") === expected;
    return result;
  };

  // The original controlled provider rejects inference; preparation is deterministic.
  let temporaryMessage = 0;
  const send = () => kind === "temporary"
    ? service.startTemporaryConversationTurn(session.sessionId, { conversationId: "temporary", message: "Continue.", messageId: `skills-preparation-${++temporaryMessage}` })
    : kind === "goal"
      ? service.updateAgentGoal(session.sessionId, { action: "set", objective: "Check this fixture.", engineId: "opencode" })
      : service.sendAgentMessage(session.sessionId, { message: "Continue." }, { engineId: "opencode" });
  await send().catch(() => null);
  assert.equal(sourceWrites, 1);
  assert.equal(refreshedInsideLocks, true);
  assert.equal(await readFile(skillPath, "utf8"), expected);
  assert.equal(await readFile(editedPath, "utf8"), expectedEdited);
  assert.equal(await readFile(pluginPath, "utf8"), expectedPlugin);
  assert.equal(await readFile(claudePath, "utf8"), expectedClaude);
  assert.equal(await readFile(customPath, "utf8"), custom);
  assert.equal(events.some((event) => event.reason === "agent-skills-updated"), true);
  await send().catch(() => null);
  assert.equal(sourceWrites, 1);
});

for (const practice of [true, false]) test(`${practice ? "practice" : "ordinary"} project agent guidance ${practice ? "stays out of" : "remains in"} Current changes`, async (t) => {
  const lock = agentWriteLockHarness();
  const { service, session, runtime, root, project } = await terminalServiceFixture(t, lock, {
    opencodeTerminalController: { createServerProcess() { throw new Error("The test does not start an AI provider."); } }
  });
  project.runProjectSourceExclusive = async (operation) => operation();
  if (practice) {
    // A learning-space practice project's context root is named by its reserved slug.
    runtime.projectContextRoot = path.join(root, "learning", "learner", "practice", `training-${"a".repeat(32)}`);
    await mkdir(runtime.projectContextRoot, { recursive: true });
  }
  const projectRoot = session.metadata.source_path;
  await outdatedSkillFixture(projectRoot);
  await rm(path.join(projectRoot, ".claude/settings.json"));
  await service.sendAgentMessage(session.sessionId, { message: "Continue." }, { engineId: "opencode" }).catch(() => null);
  await access(path.join(projectRoot, ".claude/settings.json"));
  const { stdout } = await execFileAsync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: projectRoot });
  const guidance = stdout.split("\n").filter((line) => /^\?\? \.(agents|claude|codex|opencode)\//u.test(line));
  const exclude = await readFile(path.join(projectRoot, ".git/info/exclude"), "utf8");
  if (practice) {
    assert.deepEqual(guidance, []);
    assert.match(stdout, /genesis\/blueprint\.md/u);
    for (const pattern of [".agents/", ".claude/", ".codex/", ".opencode/"]) assert.equal(exclude.split("\n").filter((line) => line === pattern).length, 1);
    await service.sendAgentMessage(session.sessionId, { message: "Continue." }, { engineId: "opencode" }).catch(() => null);
    assert.equal(await readFile(path.join(projectRoot, ".git/info/exclude"), "utf8"), exclude);
  } else {
    assert.equal(guidance.length > 0, true);
    assert.doesNotMatch(exclude, /^\.agents\/$/mu);
  }
});

// F17: a refresh left Genesis's newer content in tracked files uncommitted, which every pass's start and finish and
// every clean-tree check then refused, though the AI never touched them.
test("a guidance refresh commits only the tracked files it changed and leaves the person's own changes as they were", async (t) => {
  const lock = agentWriteLockHarness();
  const { service, session, project } = await terminalServiceFixture(t, lock, {
    opencodeTerminalController: { createServerProcess() { throw new Error("The test does not start an AI provider."); } }
  });
  project.runProjectSourceExclusive = async (operation) => operation();
  const projectRoot = session.metadata.source_path;
  const git = async (...args) => (await execFileAsync("git", args, { cwd: projectRoot })).stdout;
  await git("init", "--quiet");
  await initializeGenesisProject({ projectRoot });
  const claudePath = path.join(projectRoot, ".claude/settings.json");
  const expectedClaude = await readFile(claudePath, "utf8");
  // An older Genesis's settings, committed as the project has them.
  await writeFile(claudePath, "{}\n");
  await writeFile(path.join(projectRoot, "staged.txt"), "committed\n");
  await writeFile(path.join(projectRoot, "unstaged.txt"), "committed\n");
  await git("add", "--all");
  await git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--quiet", "-m", "Project");
  const base = (await git("rev-parse", "HEAD")).trim();
  await writeFile(path.join(projectRoot, "staged.txt"), "the person's staged change\n");
  await git("add", "staged.txt");
  await writeFile(path.join(projectRoot, "unstaged.txt"), "the person's unstaged change\n");
  const person = async () => ({
    status: await git("status", "--porcelain", "--untracked-files=no"),
    staged: await git("diff", "--cached"),
    unstaged: await git("diff")
  });
  const before = await person();
  assert.equal(before.status, "M  staged.txt\n M unstaged.txt\n");

  await service.sendAgentMessage(session.sessionId, { message: "Continue." }, { engineId: "opencode" }).catch(() => null);

  assert.equal(await readFile(claudePath, "utf8"), expectedClaude);
  assert.deepEqual(await person(), before);
  assert.equal((await git("rev-parse", "HEAD^")).trim(), base);
  assert.equal((await git("log", "-1", "--format=%s")).trim(), "Refresh Genesis agent integrations and skills");
  assert.deepEqual((await git("diff-tree", "--no-commit-id", "--name-only", "-r", "HEAD")).trim().split("\n"), [".claude/settings.json"]);
  assert.equal(await git("show", "HEAD:.claude/settings.json"), expectedClaude);
});

test("a Stack skill missing from the project's installed packages leaves chat delivery and preparation recovery available", async (t) => {
  const lock = agentWriteLockHarness();
  const warnings = [];
  const events = [];
  const { service, session, project } = await terminalServiceFixture(t, lock, {
    logger: { ...silentLogger, warn(event) { warnings.push(event); } },
    publishSessionChanged: { agentTerminal: async (_sessionId, event) => events.push(event) }
  });
  const projectRoot = session.metadata.source_path;
  const { skillPath, original, stackPackage } = await missingStackSkillFixture(projectRoot);
  session.workspaceSetup = { status: "succeeded", recipeHash: "unchanged-install-command" };
  project.runProjectSourceExclusive = async () => assert.fail("Unavailable skills must not change source.");

  await assert.rejects(inspectGenesisSkills({ projectRoot }), { code: "AGENT_SKILL_UNAVAILABLE" });
  // Delivery reaches assistant admission; this fixture has no durable selection.
  await assert.rejects(service.sendAgentMessage(session.sessionId,
    { message: "Help repair dependencies." }, { engineId: "opencode" }),
  { code: "vibe64_assistant_selection_invalid" });
  assert.equal(session.workspaceSetup.status, "required");
  assert.equal(session.workspaceSetup.recipeHash, "");
  assert.match(session.workspaceSetup.diagnostic, /example-skill-stack\/skills\/example-framework/u);
  assert.doesNotMatch(session.workspaceSetup.diagnostic, /genesis-compiler/u);
  assert.equal(events.some((event) => event.reason === "workspace-setup-updated"), true);
  assert.equal(warnings.some((event) => event.event === "vibe64.agent_skills.preparation_required"), true);
  assert.equal(await readFile(skillPath, "utf8"), original);
  await assert.rejects(access(path.join(stackPackage, "skills")), { code: "ENOENT" });
});

test("a Stack skill the session's installed packages lack is noticed once and never asks for preparation again", async (t) => {
  const warnings = [];
  const events = [];
  const { service, session, runtime, project } = await terminalServiceFixture(t, agentWriteLockHarness(), {
    inspectAgentSkills: async ({ projectRoot }) => {
      throw Object.assign(new Error(`Selected Agent Skill is unavailable: ${projectRoot}/node_modules/example-skill-stack/skills/example-framework`),
        { code: "AGENT_SKILL_UNAVAILABLE", name: "GenesisError" });
    },
    logger: { ...silentLogger, warn(event) { warnings.push(event); } },
    publishSessionChanged: { agentTerminal: async (_sessionId, event) => events.push(event) }
  });
  const projectRoot = session.metadata.source_path;
  await execFileAsync("git", ["init", "--quiet"], { cwd: projectRoot });
  await initializeGenesisProject({ projectRoot });
  project.runProjectSourceExclusive = async () => assert.fail("An unavailable skill must not change source.");
  for (const messageId of ["first", "second"]) {
    // A preparation that reinstalls the same older packages, as in a session behind its project.
    session.workspaceSetup = { status: "succeeded", recipeHash: "same-older-packages" };
    // Delivery reaches assistant admission; this fixture has no durable selection.
    await assert.rejects(service.sendAgentMessage(session.sessionId,
      { message: "Why does the project not start?", messageId }, { engineId: "opencode" }),
    { code: "vibe64_assistant_selection_invalid" });
    if (messageId === "first") assert.equal(session.workspaceSetup.status, "required");
  }
  assert.equal(session.workspaceSetup.status, "succeeded", "the second message leaves the prepared workspace alone");
  assert.equal(events.filter((event) => event.reason === "workspace-setup-updated").length, 1);
  const notices = (await runtime.store.readConversationLog(session.sessionId)).filter((turn) => turn.system);
  assert.equal(notices.length, 1);
  assert.match(notices[0].system.text, /^This session's installed packages lack an Agent Skill its Stack selects: Selected Agent Skill is unavailable: /u);
  assert.match(notices[0].system.text, /Your message was still sent/u);
  assert.match(notices[0].system.text, /Prepare workspace reinstalls the packages; if this session is behind its project, Update this session first/u);
  assert.doesNotMatch(notices[0].system.text, /cannot be read|fix the file/u);
  assert.deepEqual(events.filter((event) => event.reason === "agent-skill-unavailable").map((event) => event.conversationLogPatch.turn.system.text),
    [notices[0].system.text]);
  assert.equal(warnings.filter((event) => event.event === "vibe64.agent_skills.preparation_required").length, 2);
});

test("a pending Stack section proposal neither defers skill refresh nor changes source", async (t) => {
  const warnings = [];
  const { service, session, project } = await terminalServiceFixture(t, agentWriteLockHarness(), {
    logger: { ...silentLogger, warn(event) { warnings.push(event); } }
  });
  const projectRoot = session.metadata.source_path;
  await execFileAsync("git", ["init", "--quiet"], { cwd: projectRoot });
  await initializeGenesisProject({ projectRoot });
  await addGenesisStack({ projectRoot, pieces: ["jskit"] });
  const stackPath = path.join(projectRoot, "genesis/stack.md");
  const stack = (await readFile(stackPath, "utf8"))
    .replace(/\n## Resource estimates\n[\s\S]*?(?=\n## |$)/u, "");
  await writeFile(stackPath, stack);
  session.workspaceSetup = { status: "succeeded", recipeHash: "existing-setup" };
  project.runProjectSourceExclusive = async () => assert.fail("A pending proposal must not change source.");
  // Genesis lists an unadopted component section as pending; the Stack still reads.
  await inspectGenesisSkills({ projectRoot });
  await assert.rejects(service.sendAgentMessage(session.sessionId,
    { message: "Help repair project setup." }, { engineId: "opencode" }),
  { code: "vibe64_assistant_selection_invalid" });
  assert.deepEqual(session.workspaceSetup, { status: "succeeded", recipeHash: "existing-setup" });
  assert.equal(await readFile(stackPath, "utf8"), stack);
  assert.equal(warnings.some((event) => event.event === "vibe64.agent_skills.refresh_deferred"), false);
});

test("an undecided competing Stack section defers skill refresh without blocking repair chat", async (t) => {
  const warnings = [];
  const ambiguous = Object.assign(new Error("Decide `## Connected development` first. Author one complete project section."), {
    code: "STACK_SECTION_AMBIGUOUS",
    details: { name: "Connected development", sources: ["component:nodejs", "component:python"], proposals: [] }
  });
  const { service, session, project } = await terminalServiceFixture(t, agentWriteLockHarness(), {
    inspectAgentSkills: async () => { throw ambiguous; },
    logger: { ...silentLogger, warn(event) { warnings.push(event); } }
  });
  const projectRoot = session.metadata.source_path;
  await execFileAsync("git", ["init", "--quiet"], { cwd: projectRoot });
  await initializeGenesisProject({ projectRoot });
  const stackPath = path.join(projectRoot, "genesis/stack.md");
  const stack = await readFile(stackPath, "utf8");
  session.workspaceSetup = { status: "succeeded", recipeHash: "existing-setup" };
  project.runProjectSourceExclusive = async () => assert.fail("An undecided section must not change source.");
  await assert.rejects(service.sendAgentMessage(session.sessionId,
    { message: "Help decide the connected development section." }, { engineId: "opencode" }),
  { code: "vibe64_assistant_selection_invalid" });
  assert.deepEqual(session.workspaceSetup, { status: "succeeded", recipeHash: "existing-setup" });
  assert.equal(await readFile(stackPath, "utf8"), stack, "Vibe64 never picks one of the competing proposals");
  assert.equal(warnings.some((event) => event.event === "vibe64.agent_skills.refresh_deferred" &&
    event.code === "STACK_SECTION_AMBIGUOUS"), true);
});

test("any failure preparing the AI's guidance is logged and never stops the message", async (t) => {
  const warnings = [];
  const { service, session, project } = await terminalServiceFixture(t, agentWriteLockHarness(), {
    inspectAgentSkills: async () => { throw new Error("The skills directory cannot be listed."); },
    logger: { ...silentLogger, warn(event) { warnings.push(event); } }
  });
  const projectRoot = session.metadata.source_path;
  await execFileAsync("git", ["init", "--quiet"], { cwd: projectRoot });
  await initializeGenesisProject({ projectRoot });
  project.runProjectSourceExclusive = async () => assert.fail("A failed preparation must not change source.");
  // Delivery reaches assistant admission; this fixture has no durable selection.
  await assert.rejects(service.sendAgentMessage(session.sessionId,
    { message: "Why does the project not start?" }, { engineId: "opencode" }),
  { code: "vibe64_assistant_selection_invalid" });
  assert.deepEqual(warnings.filter((event) => event.event === "vibe64.agent_skills.preparation_failed").map((event) => event.error),
    ["The skills directory cannot be listed."]);
});

test("a Genesis that never answers while the AI's guidance is prepared does not hold the message", async (t) => {
  const warnings = [];
  const { service, session, project } = await terminalServiceFixture(t, agentWriteLockHarness(), {
    genesisTimeoutMs: 100,
    inspectAgentSkills: () => new Promise(() => {}),
    logger: { ...silentLogger, warn(event) { warnings.push(event); } }
  });
  const projectRoot = session.metadata.source_path;
  await execFileAsync("git", ["init", "--quiet"], { cwd: projectRoot });
  await initializeGenesisProject({ projectRoot });
  project.runProjectSourceExclusive = async () => assert.fail("An abandoned preparation must not change source.");
  // Delivery reaches assistant admission; this fixture has no durable selection.
  await assert.rejects(service.sendAgentMessage(session.sessionId,
    { message: "Why does the project not start?" }, { engineId: "opencode" }),
  { code: "vibe64_assistant_selection_invalid" });
  assert.deepEqual(warnings.filter((event) => event.event === "vibe64.agent_skills.preparation_failed").map((event) => event.code),
    ["vibe64_genesis_timeout"]);
});

const UNREADABLE_NOTICE_END = " Your message was still sent, and the AI is told about it so it can fix the file.";

async function unreadableFileNotices(runtime, sessionId) {
  return (await runtime.store.readConversationLog(sessionId))
    .filter((turn) => turn.system?.text.startsWith("A project file cannot be read: "));
}

test("a malformed Verification line neither stops the message nor the AI that can fix it", async (t) => {
  const provider = await controllerHarness();
  t.after(() => closeControllerHarness(provider));
  const warnings = [];
  const { service, session, runtime, project } = await terminalServiceFixture(t, agentWriteLockHarness(), {
    assistantSelection: provider.selection,
    logger: { ...silentLogger, warn(event) { warnings.push(event); } },
    opencodeTerminalController: provider.controllerOptions
  });
  const projectRoot = session.metadata.source_path;
  await execFileAsync("git", ["init", "--quiet"], { cwd: projectRoot });
  await initializeGenesisProject({ projectRoot });
  const stackPath = path.join(projectRoot, "genesis/stack.md");
  // Prose after the backticked arguments: Genesis cannot read the Verification section.
  const entry = "- Verify `changed`: `npm` `run` `test:changed` (while working: only the changed files)";
  const stack = `${(await readFile(stackPath, "utf8")).trimEnd()}\n\n## Verification\n\n${entry}\n`;
  await writeFile(stackPath, stack);
  project.runProjectSourceExclusive = async () => assert.fail("An unreadable Stack must not change source.");
  runtime.renderPrompt = async (_id, input) => ({ prompt: input.request });
  service.configureAssistantRuntime({ listConnections: provider.controllerOptions.listConnections,
    resolveConnection: provider.controllerOptions.resolveConnection });

  const result = await service.sendAgentMessage(session.sessionId,
    { message: "Fix the project's Stack file.", messageId: "repair-the-stack" });

  assert.equal(result.delivered, true, JSON.stringify(result));
  assert.equal(provider.promptCalls.length, 1);
  const notices = await unreadableFileNotices(runtime, session.sessionId);
  assert.deepEqual(notices.map((turn) => turn.system.text), ["A project file cannot be read: genesis/stack.md (line 1 of its section): " +
    `Every verification command and argument must be one separate non-empty backticked value. Found: "${entry}".${UNREADABLE_NOTICE_END}`]);
  assert.deepEqual(warnings.filter((event) => event.event === "vibe64.agent_skills.project_file_unreadable").map((event) => event.code),
    ["STACK_VERIFICATION_INVALID"]);
  assert.equal(await readFile(stackPath, "utf8"), stack);
  // The AI's own instructions carry Genesis's diagnostic, so it can repair the file.
  const instructions = await vibe64ConversationInstructions({ workdir: projectRoot, promptContext: {
    scope: "session", conversationKind: "main",
    session: { managedDatabaseRefresh: true, managedEnvironment: true, managedGit: true, managedPreview: true } } });
  assert.match(instructions, /Project opening state: attention\./u);
  assert.ok(instructions.includes("Every verification command and argument must be one separate non-empty backticked value."));
});

test("an agent integration file Genesis cannot read is noticed once per conversation and never stops the message", async (t) => {
  const warnings = [];
  const events = [];
  const { service, session, runtime, project } = await terminalServiceFixture(t, agentWriteLockHarness(), {
    logger: { ...silentLogger, warn(event) { warnings.push(event); } },
    publishSessionChanged: { agentTerminal: async (_sessionId, event) => events.push(event) }
  });
  const projectRoot = session.metadata.source_path;
  await execFileAsync("git", ["init", "--quiet"], { cwd: projectRoot });
  await initializeGenesisProject({ projectRoot });
  await mkdir(path.join(projectRoot, ".claude"), { recursive: true });
  await writeFile(path.join(projectRoot, ".claude/settings.json"), "{ \"hooks\": ");
  project.runProjectSourceExclusive = async () => assert.fail("An unreadable integration file must not change source.");
  for (const messageId of ["first", "second"]) {
    // Delivery reaches assistant admission; this fixture has no durable selection.
    await assert.rejects(service.sendAgentMessage(session.sessionId,
      { message: "Why does the project not start?", messageId }, { engineId: "opencode" }),
    { code: "vibe64_assistant_selection_invalid" });
  }
  const notices = await unreadableFileNotices(runtime, session.sessionId);
  assert.equal(notices.length, 1);
  assert.match(notices[0].system.text, /^A project file cannot be read: \.claude\/settings\.json is not valid JSON: /u);
  assert.ok(notices[0].system.text.endsWith(UNREADABLE_NOTICE_END));
  const published = events.filter((event) => event.reason === "project-file-unreadable");
  assert.equal(published.length, 1);
  assert.equal(published[0].conversationLogPatch.type, "upsert-turn");
  assert.equal(published[0].conversationLogPatch.turn.system.text, notices[0].system.text);
  assert.deepEqual(warnings.filter((event) => event.event === "vibe64.agent_skills.project_file_unreadable").map((event) => event.code),
    ["CLAUDE_SETTINGS_INVALID", "CLAUDE_SETTINGS_INVALID"]);
  assert.equal(await readFile(path.join(projectRoot, ".claude/settings.json"), "utf8"), "{ \"hooks\": ");
});

test("assistant inspection and active-turn steering leave outdated source skills untouched", async (t) => {
  const lock = agentWriteLockHarness();
  const { service, session, project } = await terminalServiceFixture(t, lock, {
    opencodeTerminalController: {
      createServerProcess() { throw new Error("The test does not start an AI provider."); }
    }
  });
  // Copies Git tracks are source, which only a prepared refresh under the source lock writes.
  const { skillPath, original } = await outdatedSkillFixture(session.metadata.source_path, { tracked: true });
  let sourceWrites = 0;
  project.runProjectSourceExclusive = async () => {
    sourceWrites += 1;
    assert.fail("This operation must remain read-only.");
  };
  // Neither call fails with anything unexpected: inspection answers that this fixture's session has no assistant to
  // prepare, and the steering message reaches assistant admission, which its missing durable selection refuses.
  assert.deepEqual(await service.ensureAgentSession(session.sessionId, { engineId: "opencode" }),
    { ok: true, sessionId: session.sessionId, started: false });
  assert.equal(await readFile(skillPath, "utf8"), original);
  session.agentRuns = [{ state: "active", runId: "main-turn" }];
  await assert.rejects(service.sendAgentMessage(session.sessionId, { message: "One more detail." }, { engineId: "opencode" }),
    { code: "vibe64_assistant_selection_invalid" });
  assert.equal(await readFile(skillPath, "utf8"), original);
  assert.equal(sourceWrites, 0);
});

test("integration continuation recovers provider acceptance after local write failure without resending", async (t) => {
  let historyUnavailable = true;
  const provider = await controllerHarness({
    withCommandBoundary: true,
    beforeMessages() { if (historyUnavailable) throw new Error("History unavailable."); }
  });
  t.after(() => closeControllerHarness(provider));
  const lock = { store: {} };
  const { service, runtime, session, root } = await terminalServiceFixture(t, lock, {
    opencodeTerminalController: provider.controllerOptions
  });
  session.metadata.assistant_selection = provider.session.metadata.assistant_selection;
  const junior = { ...JSON.parse(session.metadata.assistant_selection), selectionSource: "explicit" };
  await createAssistantRoutingStore({ systemRoot: path.join(root, "system") }).write({ owner: { senior: junior, junior }, nonOwner: {} }, 0);
  service.configureAssistantRuntime({
    readAssistantAccess: async () => ({ available: true, ownerOnly: false, connectionIdentity: "shared-deepseek" }),
    resolveConnection: provider.controllerOptions.resolveConnection,
    listConnections: provider.controllerOptions.listConnections
  });
  await service.ensureAgentSession(session.sessionId);
  runtime.renderPrompt = async (_sessionId, input) => ({ prompt: input.request });
  await runtime.store.writeConversationUserMessage(session.sessionId, { text: "Configure mail." });
  const turn = await runtime.store.writeConversationAssistantMessage(session.sessionId, {
    text: 'Configure mail.\n\n```vibe64-integration\n{"integrationId":"mail"}\n```'
  });
  const input = { turnId: turn.turnId, requestId: turn.integrationSetup.requestId };
  const completion = await runtime.store.completeIntegrationSetupRequest(session.sessionId, {
    ...input, configurationHash: "a".repeat(64), verifiedAt: "2026-09-11T08:00:00.000Z"
  });
  const writeUser = runtime.store.writeConversationUserMessage;
  runtime.store.writeConversationUserMessage = async () => { throw new Error("Local disk write failed."); };
  const missing = await service.resumeIntegrationContinuation(session.sessionId, input, {
    readIntegrationConfiguration: async () => ({ ok: false, code: "vibe64_integration_configuration_unavailable",
      error: "Integration configuration cannot be checked before continuing." })
  });
  assert.equal(missing.code, "vibe64_integration_configuration_unavailable");
  for (const current of [
    { baseHash: "b".repeat(64), configuration: { integrations: { mail: {} } } },
    { baseHash: "a".repeat(64), configuration: { integrations: {} } }
  ]) {
    const changed = await service.resumeIntegrationContinuation(session.sessionId, input, {
      readIntegrationConfiguration: async () => ({ ok: true, ...current })
    });
    assert.equal(changed.code, "vibe64_integration_configuration_changed");
    assert.equal(changed.integrationSetup.continuation.status, "pending");
    assert.equal(provider.promptCalls.length, 0);
  }
  const contenders = await Promise.all([0, 1].map(() => service.resumeIntegrationContinuation(session.sessionId, input, {
    readIntegrationConfiguration: async () => ({ ok: true, baseHash: "a".repeat(64),
      configuration: { integrations: { mail: {} } } })
  })));
  const uncertain = contenders[0];
  assert.equal(contenders[1].code, "vibe64_integration_continuation_unconfirmed");
  assert.equal(contenders[1].integrationSetup.continuationMessageId, completion.continuationMessageId);
  assert.equal(uncertain.code, "vibe64_integration_continuation_unconfirmed");
  assert.equal(uncertain.integrationSetup.continuation.status, "sending");
  assert.equal(provider.promptCalls.length, 1);
  runtime.store.writeConversationUserMessage = writeUser;
  const stillUnknown = await service.resumeIntegrationContinuation(session.sessionId, input);
  assert.equal(stillUnknown.code, "vibe64_integration_continuation_unconfirmed");
  assert.equal(provider.promptCalls.length, 1);
  historyUnavailable = false;
  const recovered = await service.resumeIntegrationContinuation(session.sessionId, input);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.integrationSetup.continuation.status, "accepted");
  assert.equal(recovered.integrationSetup.continuationMessageId, completion.continuationMessageId);
  assert.equal((await service.resumeIntegrationContinuation(session.sessionId, input)).ok, true);
  assert.equal(provider.promptCalls.length, 1);
});

test("a member's integration continuation waits for the owner's main AI without sending", async (t) => {
  const provider = await controllerHarness();
  t.after(() => closeControllerHarness(provider));
  const { service, runtime, session, root } = await terminalServiceFixture(t, { store: {} }, {
    opencodeTerminalController: provider.controllerOptions
  });
  const shared = { ...JSON.parse(provider.session.metadata.assistant_selection), selectionSource: "explicit" };
  session.metadata.assistant_selection = JSON.stringify(shared);
  const preferences = JSON.stringify({ mode: "senior" });
  await runtime.store.writeMetadataValue(session.sessionId, "assistant_routing", preferences);
  await createAssistantRoutingStore({ systemRoot: path.join(root, "system") }).write({ owner: { senior: shared, junior: shared },
    nonOwner: { colleague: shared } }, 0);
  service.configureAssistantRuntime({
    listConnections: provider.controllerOptions.listConnections,
    resolveConnection: provider.controllerOptions.resolveConnection,
    readAssistantAccess: async ({ modelProviderId }) => ({ available: true, ownerOnly: false, connectionIdentity: `connection:${modelProviderId}` })
  });
  runtime.renderPrompt = async (_id, input) => ({ prompt: input.request });
  await runtime.store.writeConversationUserMessage(session.sessionId, { text: "Configure mail." });
  const turn = await runtime.store.writeConversationAssistantMessage(session.sessionId, {
    text: 'Configure mail.\n\n```vibe64-integration\n{"integrationId":"mail"}\n```'
  });
  const input = { turnId: turn.turnId, requestId: turn.integrationSetup.requestId };
  await runtime.store.completeIntegrationSetupRequest(session.sessionId, {
    ...input, configurationHash: "a".repeat(64), verifiedAt: "2026-09-11T08:00:00Z"
  });
  const outcome = await service.resumeIntegrationContinuation(session.sessionId, input, {
    vibe64User: { username: "member", role: "member" },
    readIntegrationConfiguration: async () => ({ ok: true, baseHash: "a".repeat(64), configuration: { integrations: { mail: {} } } })
  }).catch(error => error);
  assert.equal(outcome.code, "vibe64_main_chat_approval_required", JSON.stringify(outcome));
  assert.equal(provider.promptCalls.length, 0);
  assert.equal(session.metadata.assistant_routing, preferences);
});

test("integration continuation cannot execute for an archived or renewal-quiesced session", async (t) => {
  for (const state of ["archived", "renewal-quiesced"]) {
    const { service, runtime, session } = await terminalServiceFixture(t, { store: {} });
    await runtime.store.writeConversationUserMessage(session.sessionId, { text: "Configure mail." });
    const turn = await runtime.store.writeConversationAssistantMessage(session.sessionId, {
      text: 'Configure mail.\n\n```vibe64-integration\n{"integrationId":"mail"}\n```'
    });
    const input = { turnId: turn.turnId, requestId: turn.integrationSetup.requestId };
    await runtime.store.completeIntegrationSetupRequest(session.sessionId, {
      ...input, configurationHash: "a".repeat(64), verifiedAt: "2026-09-11T08:00:00Z"
    });
    if (state === "archived") {
      await runtime.store.writeStatus(session.sessionId, "archived");
      await runtime.store.publishSessionArchive(session.sessionId);
    } else {
      await runtime.store.quiesceSessionForRenewal({ sourceSessionId: session.sessionId,
        renewalId: "integration-renewal", quiescedAt: "2026-09-11T08:01:00Z" });
    }
    let requestReads = 0;
    const readRequest = runtime.store.readIntegrationSetupRequest;
    runtime.store.readIntegrationSetupRequest = async (...args) => { requestReads += 1; return readRequest(...args); };
    await assert.rejects(service.resumeIntegrationContinuation(session.sessionId, input), {
      code: state === "archived" ? "vibe64_session_archived" : "vibe64_session_renewal_quiesced"
    });
    assert.equal(requestReads, 0, "Session admission must reject before request or provider processing.");
    assert.equal((await readRequest(session.sessionId, input.turnId)).continuation.status, "pending");
  }
});

test("output attempts invalidate output state in other clients", async (t) => {
  const published = [];
  const lock = agentWriteLockHarness();
  const { service, session } = await terminalServiceFixture(t, lock, {
    publishSessionChanged: {
      async outputTarget(sessionId, payload) {
        published.push({ payload, sessionId });
      }
    }
  });

  const result = await service.startOutputTargetTerminal(session.sessionId, {
    outputTargetId: "missing",
    originId: "tab:preview-a"
  });

  assert.equal(result.ok, false);
  assert.deepEqual(published, [{
    payload: {
      originId: "tab:preview-a",
      reason: "output-target-started"
    },
    sessionId: session.sessionId
  }]);
});

test("workspace setup admission takes the session's repository lock, then its agent-write lock", async (t) => {
  const lock = agentWriteLockHarness({ holdFirst: true });
  const { service, session } = await terminalServiceFixture(t, lock);

  const preparing = service.prepareWorkspaceSetup(session.sessionId, {
    retry: true
  });
  await lock.firstEntered;
  const competing = await service.prepareWorkspaceSetup(session.sessionId, {
    retry: true
  });

  assert.deepEqual(competing, {
    code: "vibe64_agent_write_mode_busy",
    error: "Another assistant operation is starting. Try again in a moment.",
    ok: false,
    retryable: true
  });
  lock.releaseFirst();
  const prepared = await preparing;
  assert.equal(typeof prepared.state.status, "string");
  // The competing start is refused at the repository lock the first one holds.
  assert.deepEqual(lock.attempts, [
    { operationName: "session-repository-write", sessionId: session.sessionId },
    { operationName: "agent-write-mode", sessionId: session.sessionId },
    { operationName: "session-repository-write", sessionId: session.sessionId }
  ]);
});

test("foreground chat waits for workspace setup admission instead of failing", async (t) => {
  const provider = await controllerHarness();
  t.after(() => closeControllerHarness(provider));
  const lock = agentWriteLockHarness({
    holdFirst: true
  });
  const { service, session, runtime } = await terminalServiceFixture(t, lock, {
    assistantSelection: provider.selection, opencodeTerminalController: provider.controllerOptions
  });
  runtime.renderPrompt = async (_id, input) => ({ prompt: input.request });
  service.configureAssistantRuntime({ listConnections: provider.controllerOptions.listConnections,
    resolveConnection: provider.controllerOptions.resolveConnection });

  const preparing = service.prepareWorkspaceSetup(session.sessionId, {
    retry: true
  });
  await lock.firstEntered;
  let sendSettled = false;
  const sending = service.sendAgentMessage(session.sessionId, {
    message: "Send this after setup.",
    messageId: "message-after-workspace-setup"
  }).finally(() => {
    sendSettled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(sendSettled, false);
  lock.releaseFirst();
  await preparing;
  const result = await sending;

  assert.equal(result.delivered, true, JSON.stringify(result));
  assert.equal(provider.promptCalls.length, 1);
  assert.deepEqual(lock.attempts.slice(0, 3), [
    { operationName: "session-repository-write", sessionId: session.sessionId },
    { operationName: "agent-write-mode", sessionId: session.sessionId },
    {
      operationName: "agent-write-mode",
      sessionId: session.sessionId,
      waitMs: 60_000
    }
  ]);
});

test("assistant preparation waits for overlapping admission instead of reporting unknown status", async (t) => {
  const lock = agentWriteLockHarness({
    holdFirst: true,
    secondValue: { ok: true }
  });
  const { service, session } = await terminalServiceFixture(t, lock, { assistantSelection: CODEX_SELECTION });
  const preparing = service.prepareWorkspaceSetup(session.sessionId, { retry: true });
  await lock.firstEntered;
  let settled = false;
  const checking = service.ensureAgentSession(session.sessionId).finally(() => {
    settled = true;
  });
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(settled, false);
  } finally {
    lock.releaseFirst();
    await preparing;
  }
  assert.equal((await checking).ok, true);
  assert.equal(lock.attempts.filter((attempt) => attempt.operationName === "agent-write-mode")[1].waitMs, 10_000);
});

// The page prepares a session's assistant when it opens; a cold assistant (its provider starting, or setup holding the
// session) can outlast the hosted edge's minute.
test("the page's assistant preparation answers within two seconds while it waits, and its repeat joins it", async (t) => {
  const lock = agentWriteLockHarness({
    holdFirst: true,
    secondValue: { ok: true }
  });
  const { service, session } = await terminalServiceFixture(t, lock, { assistantSelection: CODEX_SELECTION });
  const preparing = service.prepareWorkspaceSetup(session.sessionId, { retry: true });
  await lock.firstEntered;
  try {
    const first = await Promise.race([
      service.prepareAgentSession(session.sessionId),
      delay(3_000, "still waiting", { ref: false })
    ]);
    assert.notEqual(first, "still waiting", "the preparation waited for the assistant");
    assert.deepEqual(first, { ok: true, preparing: true, sessionId: session.sessionId, waitingFor: "preparing" });
    const repeated = service.prepareAgentSession(session.sessionId);
    lock.releaseFirst();
    assert.equal((await repeated).ok, true);
    assert.equal(lock.attempts.filter((attempt) => attempt.waitMs === 10_000).length, 1,
      "the repeat joined the running preparation");
  } finally {
    lock.releaseFirst();
    await preparing;
  }
});

test("assistant reconciliation retains structured failure diagnostics", async (t) => {
  const warnings = [];
  const lock = agentWriteLockHarness();
  const { service, runtime, session } = await terminalServiceFixture(t, lock, {
    assistantSelection: CODEX_SELECTION,
    logger: { ...silentLogger, warn(fields) { warnings.push(fields); } }
  });
  runtime.store.runSessionExclusive = async () => ({ acquired: false });
  const busy = await service.ensureAgentSession(session.sessionId, {
    vibe64User: { username: "lee", role: "member", password: "never-log-this" }
  });
  assert.equal(busy.code, "vibe64_agent_write_mode_busy");
  assert.equal(warnings[0].event, "vibe64.agent_session.reconciliation_failed");
  assert.equal(warnings[0].code, busy.code);
  assert.equal(warnings[0].sessionId, session.sessionId);
  assert.equal(warnings[0].username, "lee");
  assert.equal(typeof warnings[0].durationMs, "number");

  const failure = Object.assign(new Error("Provider connection failed"), { code: "provider_unavailable" });
  runtime.store.runSessionExclusive = async () => { throw failure; };
  const failed = await runWithProjectRequestContext({ vibe64User: { username: "kim", role: "owner" } }, () => (
    service.ensureAgentSession(session.sessionId, { vibe64User: { username: "lee" } })
  ));
  assert.equal(failed.ok, false);
  assert.equal(failed.code, failure.code);
  assert.equal(failed.error, failure.message);
  assert.equal(warnings[1].code, failure.code);
  assert.equal(warnings[1].event, "vibe64.agent_session.reconciliation_failed");
  assert.equal(warnings[1].username, "kim");

  await service.ensureAgentSession(session.sessionId);
  assert.equal(warnings[2].username, null);
  assert.doesNotMatch(JSON.stringify(warnings), /never-log-this|password/u);
});

test("assistant reconciliation identifies the member rejected by an owner-only connection", async (t) => {
  const warnings = [];
  const { service, session } = await terminalServiceFixture(t, agentWriteLockHarness(), {
    assistantSelection: { ...CODEX_SELECTION, engineId: "opencode", agentId: "build", modelProviderId: "personal" },
    logger: { ...silentLogger, warn(fields) { warnings.push(fields); } }
  });
  service.configureAssistantRuntime({ readAssistantAccess: async () => ({ ownerOnly: true }) });
  await assert.rejects(service.ensureAgentSession(session.sessionId, {
    engineId: "opencode",
    vibe64User: { username: "lee", role: "member" }
  }), { code: "vibe64_assistant_owner_required" });
  assert.equal(warnings[0].code, "vibe64_assistant_owner_required");
  assert.equal(warnings[0].username, "lee");
});

test("message failure logs identify the authenticated actor without copying message input", async (t) => {
  const warnings = [];
  const { service, runtime, session } = await terminalServiceFixture(t, agentWriteLockHarness(), {
    logger: { ...silentLogger, warn(fields) { warnings.push(fields); } }
  });
  runtime.store.runSessionExclusive = async () => ({ acquired: false });
  await assert.rejects(runWithProjectRequestContext({ vibe64User: { username: "lee", role: "member" } }, () => (
    service.sendAgentMessage(session.sessionId, {
      message: "private-message-text", username: "spoofed-user"
    }, { vibe64User: { username: "kim" } })
  )), { code: "vibe64_agent_write_mode_busy" });
  const event = warnings.find((entry) => entry.event === "vibe64.agent_message.delivery_failed");
  assert.equal(event.username, "lee");
  assert.doesNotMatch(JSON.stringify(event), /private-message-text|spoofed-user/u);
});

for (const method of ["saveSessionWork", "updateSessionWork"]) {
  test(`${method} waits behind preparation and admits repository work exactly once`, async (t) => {
    const contended = deferred();
    const { runtime, service, session } = await terminalServiceFixture(t, { store: {} }, {
      logger: {
        info() {},
        warn(event) { if (event.event === "vibe64.session_lock.contended") contended.resolve(event); }
      }
    });
    const entered = deferred();
    const release = deferred();
    const preparing = runVibe64AgentWriteExclusive(runtime, session.sessionId, async () => {
      entered.resolve();
      await release.promise;
    }, { operation: "prepare-agent-session" });
    await entered.promise;
    const admitted = new Error("Repository admission reached; no Git or AI work needed for this test");
    let acquisitions = 0;
    const requested = service[method](session.sessionId, {
      onRepositoryWriteAcquired() { acquisitions += 1; throw admitted; }
    }).catch((error) => error);
    try {
      const contention = await contended.promise;
      assert.equal(contention.waitMs, 10_000);
      assert.equal(contention.owner.operation, "prepare-agent-session");
      assert.equal(acquisitions, 0);
    } finally {
      release.resolve();
      await preparing;
    }
    assert.equal(await requested, admitted);
    assert.equal(acquisitions, 1);
  });
}

test("publication rejects missing reviews and enforces the project's PR workflow before Git work", async (t) => {
  const { service, session, project } = await terminalServiceFixture(t, { store: {} });
  project.readCurrentProject = async () => ({
    repository: { mode: "github", defaultBranch: "main", github: { fullName: "example/project" } }
  });
  project.readRepositoryWorkflow = async () => ({ requirePullRequest: true });
  await assert.rejects(service.saveSessionWork(session.sessionId), { code: "vibe64_session_repository_review_changed" });
  await assert.rejects(service.saveSessionWork(session.sessionId, {
    destinationReview: { sessionId: session.sessionId, mode: "github", repository: "example/project", branch: "main" }
  }), { code: "vibe64_pull_request_required" });
});

test("Save waits for preparation, then runs although the AI started working meanwhile", async (t) => {
  const contended = deferred();
  const { runtime, service, session } = await terminalServiceFixture(t, { store: {} }, {
    codexAppServerProviderFactory() {
      return {
        close() {},
        async ensureAvailable() {
          throw new Error("Initial connection failed");
        },
        async stopRuntime() {
          return { processExitVerified: true, stopped: true };
        }
      };
    },
    logger: { ...silentLogger, warn(event) { if (event.event.endsWith(".contended")) contended.resolve(); } }
  });
  const entered = deferred();
  const release = deferred();
  const preparing = runVibe64AgentWriteExclusive(runtime, session.sessionId, async () => {
    entered.resolve();
    await release.promise;
  }, { operation: "prepare-agent-session" });
  await entered.promise;
  // Save and Update run while the AI works; the person confirmed Save first.
  const admitted = new Error("Save reached repository work.");
  const requested = service.saveSessionWork(session.sessionId, {
    onRepositoryWriteAcquired() { throw admitted; }
  }).catch((error) => error);
  try {
    await contended.promise;
    session.agentRuns = [{ active: true, state: "active", runId: "started-during-wait" }];
  } finally {
    release.resolve();
    await preparing;
  }
  assert.equal(await requested, admitted);
  session.agentRuns = [];
});

test("an interrupted Save's recovery runs while the AI works, as Save itself does", async (t) => {
  const { service, session } = await terminalServiceFixture(t, { store: {} });
  session.agentRuns = [{ active: true, state: "active", runId: "working" }];
  const admitted = new Error("Save recovery reached repository work.");
  try {
    const recovered = await service.recoverSessionWorkSave(session.sessionId, {
      onRepositoryWriteAcquired() { throw admitted; },
      recovery: { operationId: "save-1", status: "running" }
    }).catch((error) => error);
    assert.equal(recovered, admitted);
  } finally {
    session.agentRuns = [];
  }
});

test("Save preparation timeout returns an actionable retry without starting repository work", async (t) => {
  const { runtime, service, session } = await terminalServiceFixture(t, { store: {} });
  runtime.store.runSessionExclusive = async (_sessionId, _lockName, _operation, options) => {
    assert.equal(options.waitMs, 10_000);
    return { acquired: false, value: null, blockingOperation: "prepare-agent-session" };
  };
  await assert.rejects(service.saveSessionWork(session.sessionId, {
    onRepositoryWriteAcquired() { assert.fail("Timed out Save must not start"); }
  }), {
    code: "vibe64_agent_write_mode_busy",
    message: "The assistant is still reconnecting. Wait until it is ready, then try again.",
    details: { blockingOperation: "prepare-agent-session" },
    retryable: true
  });
});

test("rebase, assistant preparation and temporary repair identify their lock requests", async (t) => {
  const lock = agentWriteLockHarness();
  const { service, runtime, session } = await terminalServiceFixture(t, lock, { assistantSelection: CODEX_SELECTION });
  const operations = [];
  runtime.store.runSessionExclusive = async (_sessionId, _lockName, _operation, options) => {
    operations.push(options.operation);
    return { acquired: false };
  };
  await assert.rejects(service.updateSessionWork(session.sessionId), {
    code: "vibe64_agent_write_mode_busy"
  });
  assert.equal((await service.ensureAgentSession(session.sessionId)).code, "vibe64_agent_write_mode_busy");
  const temporaryFailure = await service.startTemporaryConversationTurn(session.sessionId, {
    conversationId: "temporary", message: "Repair this update.", messageId: "blocked-repair"
  }).catch(error => error);
  assert.equal(temporaryFailure.code, "vibe64_agent_write_mode_busy");
  assert.deepEqual(operations, ["update-session-work", "prepare-agent-session", "temporary-conversation"]);
});

test("workspace setup reuses an already-held session agent-write lock", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-workspace-nested-lock-"));
  let service = null;
  t.after(async () => {
    await service?.close();
    await rm(root, { force: true, recursive: true });
  });
  const sourcePath = path.join(root, "managed", "session-1", "source");
  const projectContextRoot = path.join(root, "authority");
  const projectRuntimeRoot = path.join(root, "runtime");
  await Promise.all([
    mkdir(sourcePath, { recursive: true }),
    mkdir(projectContextRoot, { recursive: true }),
    mkdir(projectRuntimeRoot, { recursive: true })
  ]);
  const store = createVibe64SessionStore({
    projectContextRoot,
    projectRuntimeRoot
  });
  await store.createSession({
    metadata: {
      repository_mode: "local_source",
      source_kind: "session_clone",
      source_path: sourcePath,
      source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
    },
    runtimeKind: "genesis",
    sessionId: "session-1"
  });
  const runtime = {
    getSession(sessionId) {
      return store.readSession(sessionId);
    },
    getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    projectContextRoot,
    async resolvePromptEnvironment() { return {}; },
    stateRoot: projectRuntimeRoot,
    store
  };
  const project = {
    createSessionStore() {
      return store;
    },
    createRuntime() {
      return runtime;
    },
    createRuntimeWithoutSource(options) { return this.createRuntime(options); },
    inspectWorkspaceSetup: inspectVibe64WorkspaceSetup,
    currentTargetRoot() {
      return projectContextRoot;
    },
    async projectExecutionEnvironment() {
      return {};
    },
    async readCurrentProject() {
      return { projectContextRoot, slug: "test-project" };
    },
    async readEnv() {
      return { ok: true, records: [] };
    },
    async runInProjectContext(_context, operation) {
      return operation();
    },
    async saveEnvUserValues() {
      return { ok: true };
    }
  };
  service = createTerminalService(terminalsServiceCollaborators({
    logger: silentLogger,
    codexTerminalController: { codexToolHomeRequired: false },
    env: {
      [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: path.join(root, "attachments"),
      VIBE64_AGENT_RUNTIME_DIR: path.join(root, "agent-runtimes"),
      VIBE64_RUNTIME_NAMESPACE: "test",
      VIBE64_WORKSPACE: "test"
    },
    project
  }));

  const nested = await runVibe64AgentWriteExclusive(
    runtime,
    "session-1",
    () => service.prepareWorkspaceSetup("session-1", {
      retry: true,
      runtime
    })
  );

  assert.equal(nested.acquired, true);
  assert.equal(typeof nested.value.state.status, "string");
  assert.notEqual(nested.value.code, "vibe64_agent_write_mode_busy");
});

test("repository update checks do not occupy assistant-write admission", async (t) => {
  const lock = agentWriteLockHarness({ holdFirst: true });
  const { runtime, service, session } = await terminalServiceFixture(t, lock);
  const activeAgent = runVibe64AgentWriteExclusive(
    runtime,
    session.sessionId,
    async () => null
  );
  await lock.firstEntered;
  session.metadata.source_path = "";

  await assert.rejects(
    () => service.checkSessionUpdates(session.sessionId),
    { code: "vibe64_codex_git_command_source_missing" }
  );
  assert.equal(lock.attempts.length, 1);

  lock.releaseFirst();
  assert.equal((await activeAgent).acquired, true);
});

// Where each person has their own OS account, a Save of a managed Git project
// is authored by the saving person's Git name and email, not the workspace
// service's stand-in. Writes that record commits read them as the person;
// checks never do.
// F34, 26 Dec 2026: Save and Update read the saving person's Git config (as that person, in their home) on every run.
// Whom their commits name is the session's speaker record now, made from the person's Account identity (Terminals'
// sessionCommitIdentityRecord.js): no Git config of anyone's is read, and every command they start runs as the work of
// that record.
test("Save and Update of a Vibe64 Git session read nobody's Git config, and run as the work of the session's speaker", async (t) => {
  const identityReads = [];
  const speakers = [];
  const { service, session } = await terminalServiceFixture(t, { store: {} }, {
    // Each person has their own OS account, separate from the workspace service.
    env: { VIBE64_GITHUB_ACCOUNT_MODE: "user" },
    async runCodexGitGatewayCommand(request) {
      if (request.command === "git" && request.args[0] === "config") identityReads.push(request);
      speakers.push(heldSessionCommitIdentity()?.identity?.author?.name || "");
      return { code: "test_stop", error: "Repository work is outside this test.", exitCode: 2, ok: false };
    }
  });
  session.metadata.repository_mode = "managed_git";
  const person = { username: currentOsUser().username };

  await assert.rejects(service.saveSessionWork(session.sessionId, { vibe64User: person }),
    { code: "vibe64_session_repository_review_changed" });
  await service.updateSessionWork(session.sessionId, { vibe64User: person }).catch(() => null);
  await service.checkSessionUpdates(session.sessionId, { vibe64User: person }).catch(() => null);
  assert.deepEqual(identityReads, [], "no Git config is read to name a commit");
  // The saving person, with no Account identity saved, is the session's speaker: "<person> via Vibe64".
  assert.deepEqual([...new Set(speakers)].filter(Boolean).every((name) => name === `${person.username} via Vibe64`), true,
    speakers.join(", "));
});

test("renewal workspace setup privately resumes a pending successor while public setup rejects it", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-renewal-workspace-setup-"));
  let service = null;
  t.after(async () => {
    await service?.close();
    await rm(root, { force: true, recursive: true });
  });
  const projectContextRoot = path.join(root, "authority");
  const projectRuntimeRoot = path.join(root, "runtime");
  const sourcePath = path.join(root, "managed", "sessions", "active", "renewal-successor", "source");
  await Promise.all([
    mkdir(projectContextRoot, { recursive: true }),
    mkdir(sourcePath, { recursive: true })
  ]);
  await execFileAsync("git", ["init", "--quiet", sourcePath]);
  const store = createVibe64SessionStore({
    projectContextRoot,
    projectRuntimeRoot
  });
  await store.createSession({
    runtimeKind: "genesis",
    sessionId: "renewal-source"
  });
  await store.quiesceSessionForRenewal({
    renewalId: "workspace-setup-renewal",
    sourceSessionId: "renewal-source"
  });
  await store.createRenewalPendingSession({
    actorDisplayName: "Ada",
    actorId: "ada-owner",
    confirmedAt: "2026-08-24T01:01:00.000Z",
    metadata: {
      repository_mode: "local_source",
      source_kind: "session_clone",
      source_path: sourcePath,
      source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED,
      workspace_setup: JSON.stringify({
        startedAt: "2026-08-24T01:02:00.000Z",
        status: "running",
        updatedAt: "2026-08-24T01:02:00.000Z"
      })
    },
    renewalId: "workspace-setup-renewal",
    renewedFrom: "renewal-source",
    runtimeKind: "genesis",
    sessionId: "renewal-successor"
  });
  const runtime = {
    async getSession(sessionId) {
      const session = await store.readSession(sessionId);
      return {
        ...session,
        workspaceSetup: JSON.parse(session.metadata.workspace_setup)
      };
    },
    getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async getSessionForRenewal(sessionId) {
      const session = await store.readSessionForRenewal(sessionId);
      return {
        ...session,
        workspaceSetup: JSON.parse(session.metadata.workspace_setup)
      };
    },
    getSessionForRenewalWithoutSource(sessionId) { return this.getSessionForRenewal(sessionId); },
    projectContextRoot,
    async resolvePromptEnvironment() { return {}; },
    stateRoot: projectRuntimeRoot,
    store
  };
  const project = {
    createSessionStore() {
      return store;
    },
    createRuntime() {
      return runtime;
    },
    createRuntimeWithoutSource(options) { return this.createRuntime(options); },
    inspectWorkspaceSetup: inspectVibe64WorkspaceSetup,
    currentTargetRoot() {
      return projectContextRoot;
    },
    async projectExecutionEnvironment() {
      return {};
    },
    async readCurrentProject() {
      return { projectContextRoot, slug: "test-project" };
    },
    async readEnv() {
      return { ok: true, records: [] };
    },
    async runInProjectContext(_context, operation) {
      return operation();
    },
    async saveEnvUserValues() {
      return { ok: true };
    }
  };
  service = createTerminalService(terminalsServiceCollaborators({
    logger: silentLogger,
    codexTerminalController: { codexToolHomeRequired: false },
    env: {
      [VIBE64_CODEX_ATTACHMENTS_ROOT_ENV]: path.join(root, "attachments"),
      VIBE64_AGENT_RUNTIME_DIR: path.join(root, "agent-runtimes"),
      VIBE64_RUNTIME_NAMESPACE: "test",
      VIBE64_WORKSPACE: "test"
    },
    project
  }));

  await assert.rejects(
    () => service.prepareWorkspaceSetup("renewal-successor", {
      retry: true,
      runtime
    }),
    { code: "vibe64_session_renewal_private" }
  );

  const privateAttempt = await service.prepareRenewalWorkspaceSetup("renewal-successor", {
    retry: true,
    runtime
  });
  assert.equal(privateAttempt.state.status, "unconfigured");
  const successor = await store.readSessionForRenewal("renewal-successor");
  assert.equal(
    JSON.parse(successor.metadata.workspace_setup).status,
    "unconfigured"
  );
  await assert.rejects(
    () => store.readSession("renewal-successor"),
    { code: "vibe64_session_renewal_private" }
  );
});

test("renewal terminal cleanup accepts a restored active predecessor for a later renewal", async (t) => {
  const lock = agentWriteLockHarness();
  const { root, runtime, service, session } = await terminalServiceFixture(t, lock);
  const transitionStore = createVibe64SessionStore({
    projectContextRoot: path.join(root, "renewal-authority"),
    projectRuntimeRoot: path.join(root, "renewal-runtime")
  });
  await transitionStore.createSession({
    runtimeKind: "genesis",
    sessionId: session.sessionId
  });
  await transitionStore.quiesceSessionForRenewal({
    renewalId: "finished-renewal",
    sourceSessionId: session.sessionId
  });
  const restored = await transitionStore.restoreSessionAfterRenewalCancellation({
    renewalId: "finished-renewal",
    restoredAt: "2026-08-25T01:00:00.000Z",
    sourceSessionId: session.sessionId
  });
  const runtimeDir = path.join(root, "codex-app-server-restored-renewal");
  await mkdir(runtimeDir, { recursive: true });
  await writeFile(
    path.join(runtimeDir, "runtime.json"),
    `${JSON.stringify({
      pid: 99_999_999,
      processExitVerifiedAt: "2026-08-25T01:00:01.000Z",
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
    }, null, 2)}\n`,
    "utf8"
  );
  session.metadata.agent_transport_runtime_dir = runtimeDir;
  Object.assign(session.metadata, restored.metadata);
  session.status = restored.status;
  assert.equal(session.metadata.renewal_restored_id, "finished-renewal");
  assert.equal(session.metadata.renewal_quiesced_id, undefined);

  const closed = await service.closeRenewalPredecessorSessionTerminals(session, {
    renewalId: "later-renewal",
    runtime
  });

  assert.equal(closed.ok, true);
  const requiesced = await transitionStore.quiesceSessionForRenewal({
    renewalId: "later-renewal",
    sourceSessionId: session.sessionId
  });
  assert.equal(requiesced.metadata.renewal_quiesced_id, "later-renewal");
  assert.equal(requiesced.metadata.renewal_restored_id, undefined);
});

test("renewal terminal cleanup rejects foreign quiescence and already-renewed predecessors", async (t) => {
  const lock = agentWriteLockHarness();
  // The session's services are one cleanup step: a refusal leaves them, and every other step, untouched.
  const closedServices = [];
  const realProjectServices = createProjectServices();
  const projectServices = {
    ...realProjectServices,
    closeSession(context, sessionId) {
      closedServices.push(sessionId);
      return realProjectServices.closeSession(context, sessionId);
    }
  };
  const { runtime, service, session } = await terminalServiceFixture(t, lock, { projectServices });
  // The guard's own refusal, not a later failure of a cleanup it wrongly let through.
  const refused = {
    message: /exact active or quiesced session and runtime/u,
    name: "TypeError"
  };

  session.metadata.renewal_quiesced_id = "foreign-renewal";
  await assert.rejects(
    () => service.closeRenewalPredecessorSessionTerminals(session, {
      renewalId: "requested-renewal",
      runtime
    }),
    refused,
    "an active session quiesced by another renewal"
  );

  session.status = "renewal_quiesced";
  await assert.rejects(
    () => service.closeRenewalPredecessorSessionTerminals(session, {
      renewalId: "requested-renewal",
      runtime
    }),
    refused,
    "a session quiesced by another renewal"
  );

  session.status = "active";
  delete session.metadata.renewal_quiesced_id;
  session.metadata.renewed_to = "renewal-successor";
  await assert.rejects(
    () => service.closeRenewalPredecessorSessionTerminals(session, {
      renewalId: "requested-renewal",
      runtime
    }),
    refused,
    "a session already renewed"
  );
  assert.deepEqual(closedServices, [], "no refused cleanup closed the session's services");
});

test("concurrent attachment uploads wait for one another and all retain their bytes", async (t) => {
  const waiting = new Set();
  const batchWaiting = deferred();
  const logger = {
    info() {},
    warn(event) {
      if (event.operation === "upload-agent-attachment" &&
          ["vibe64.session_lock.contended", "vibe64.session_lock.rejected"].includes(event.event)) {
        waiting.add(event.attemptId);
        if (waiting.size === 5) batchWaiting.resolve();
      }
    }
  };
  const { service, session } = await terminalServiceFixture(t, { store: {} }, { logger });
  const started = deferred();
  const release = deferred();
  const first = service.uploadAgentAttachment(session.sessionId, {
    fileName: "file-0.txt",
    stream: Readable.from((async function *() {
      started.resolve();
      yield "file-0";
      await release.promise;
    })())
  });
  await started.promise;
  const remaining = Array.from({ length: 5 }, (_, index) => service.uploadAgentAttachment(session.sessionId, {
    fileName: `file-${index + 1}.txt`,
    stream: Readable.from([`file-${index + 1}`])
  }));
  try {
    await batchWaiting.promise;
  } finally {
    release.resolve();
  }
  const results = await Promise.all([first, ...remaining]);
  for (const [index, result] of results.entries()) {
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(await readFile(result.path, "utf8"), `file-${index}`);
  }
  assert.equal(new Set(results.map((result) => result.attachmentId)).size, 6);
});

// A hosted workspace's edge ends a request after about a minute, so an upload waiting behind a long holder (setup
// preparing the workspace, Save, Update) must hear the holder's worded refusal well before that, never the edge's 504.
test("an upload waits for the session's write lock for at most thirty seconds", async (t) => {
  const lock = agentWriteLockHarness();
  const { service, session } = await terminalServiceFixture(t, lock);
  const uploaded = await service.uploadAgentAttachment(session.sessionId, {
    fileName: "bounded-wait.txt",
    stream: Readable.from(["bounded"])
  });
  assert.equal(uploaded.ok, true, JSON.stringify(uploaded));
  assert.deepEqual(lock.attempts, [
    { operationName: "agent-write-mode", sessionId: session.sessionId, waitMs: 30_000 }
  ]);
});

test("an upload waiting behind renewal rechecks session admission before writing", async (t) => {
  const waiting = deferred();
  const { runtime, service, session } = await terminalServiceFixture(t, { store: {} }, {
    logger: {
      info() {},
      warn(event) {
        if (event.operation === "upload-agent-attachment" && event.event === "vibe64.session_lock.contended") {
          waiting.resolve();
        }
      }
    }
  });
  const entered = deferred();
  const release = deferred();
  const renewal = runVibe64RenewalAgentWriteExclusive(runtime, session.sessionId, async () => {
    entered.resolve();
    await release.promise;
    await runtime.store.quiesceSessionForRenewal({
      sourceSessionId: session.sessionId,
      renewalId: "queued-upload-renewal",
      quiescedAt: "2026-09-17T03:30:00Z"
    });
  });
  await entered.promise;
  let consumed = false;
  const uploading = service.uploadAgentAttachment(session.sessionId, {
    fileName: "queued.txt",
    stream: Readable.from((async function *() {
      consumed = true;
      yield "must not be stored";
    })())
  });
  const rejected = assert.rejects(uploading, { code: "vibe64_session_renewal_quiesced" });
  try {
    await waiting.promise;
    assert.equal(consumed, false);
  } finally {
    release.resolve();
  }
  await renewal;
  await rejected;
  assert.equal(consumed, false);
});

test("an active attachment upload finishes before renewal can freeze and cleanup the session", async (t) => {
  const lock = agentWriteLockHarness();
  const { runtime, service, session } = await terminalServiceFixture(t, lock);
  const streamStarted = deferred();
  const releaseStream = deferred();
  const events = [];
  const stream = Readable.from((async function *attachmentBytes() {
    events.push("upload-stream-started");
    streamStarted.resolve();
    yield "partial";
    await releaseStream.promise;
    yield "-complete";
  })());

  const uploading = service.uploadAgentAttachment(session.sessionId, {
    fileName: "renewal-race.txt",
    stream
  }).then((result) => {
    events.push("upload-completed");
    return result;
  });
  await streamStarted.promise;

  const prematureRenewal = await runVibe64RenewalAgentWriteExclusive(
    runtime,
    session.sessionId,
    async () => {
      events.push("renewal-entered-too-early");
    }
  );
  assert.equal(prematureRenewal.acquired, false);
  assert.equal(prematureRenewal.value.code, "vibe64_agent_write_mode_busy");

  releaseStream.resolve();
  const uploaded = await uploading;
  assert.equal(uploaded.ok, true, JSON.stringify(uploaded));
  assert.equal(await readFile(uploaded.path, "utf8"), "partial-complete");

  const releaseRenewal = deferred();
  const renewalEntered = deferred();
  const renewal = runVibe64RenewalAgentWriteExclusive(
    runtime,
    session.sessionId,
    async () => {
      events.push("renewal-entered");
      renewalEntered.resolve();
      await releaseRenewal.promise;
      events.push("renewal-finished");
    }
  );
  await renewalEntered.promise;

  const blockedDelete = await service.deleteAgentAttachment(session.sessionId, {
    attachmentId: uploaded.attachmentId
  });
  assert.equal(blockedDelete.ok, false);
  assert.equal(blockedDelete.code, "vibe64_agent_write_mode_busy");
  assert.equal(await readFile(uploaded.path, "utf8"), "partial-complete");

  releaseRenewal.resolve();
  assert.equal((await renewal).acquired, true);
  const deleted = await service.deleteAgentAttachment(session.sessionId, {
    attachmentId: uploaded.attachmentId
  });
  assert.equal(deleted.ok, true, JSON.stringify(deleted));
  await assert.rejects(() => access(uploaded.path), { code: "ENOENT" });
  assert.deepEqual(events, [
    "upload-stream-started",
    "upload-completed",
    "renewal-entered",
    "renewal-finished"
  ]);
});

for (const personalMember of [false, true]) {
  test(`Save publishes captured work with unconfigured Helper and ${personalMember ? "a member's personal main chat" : "unavailable AI"}`, async (t) => {
    const events = [];
    const { project, root, service, session } = await terminalServiceFixture(t, { store: {} });
    if (personalMember) {
      service.configureAssistantRuntime({ readAssistantAccess: async () => ({ ownerOnly: true }) });
      session.metadata.assistant_selection = JSON.stringify({
        engineId: "opencode", agentId: "build", modelProviderId: "test", modelId: "test-model",
        catalogRevision: `sha256:${"a".repeat(64)}`, variantId: ""
      });
    }
    const baseline = path.join(root, "baseline");
    const source = session.metadata.source_path;
    const git = async (cwd, args) => {
      const result = await execFileAsync("git", args, {
        cwd,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Save Test", GIT_AUTHOR_EMAIL: "save@example.test",
          GIT_COMMITTER_NAME: "Save Test", GIT_COMMITTER_EMAIL: "save@example.test"
        }
      });
      return result.stdout.trim();
    };
    await git(root, ["init", "--initial-branch=main", baseline]);
    await initializeGenesisProject({ projectRoot: baseline });
    await writeFile(path.join(baseline, "app.txt"), "initial\n");
    await git(baseline, ["add", "."]);
    await git(baseline, ["commit", "-m", "Initial"]);
    const baseCommit = await git(baseline, ["rev-parse", "HEAD"]);
    await git(root, ["clone", "--branch", "main", baseline, source]);
    await git(source, ["checkout", "-b", "vibe64/session-1"]);
    Object.assign(session.metadata, {
      base_branch: "main", base_commit: baseCommit, branch: "vibe64/session-1"
    });
    project.readCurrentProject = async () => ({
      slug: "test-project",
      sourceRoot: baseline,
      repository: { mode: "local_source", defaultBranch: "main" }
    });
    project.runProjectSourceExclusive = async (operation) => operation();
    await writeFile(path.join(source, "app.txt"), "important work\n");
    const saved = await service.saveSessionWork(session.sessionId, {
      destinationReview: { sessionId: session.sessionId, mode: "local_source", repository: baseline, branch: "main" },
      operationId: "save-without-assistant",
      vibe64User: personalMember ? { username: "member", role: "member" } : null,
      onProgress(event) { events.push(event); }
    });
    assert.equal(saved.status, "saved");
    assert.equal(await git(baseline, ["rev-parse", "HEAD"]), saved.saveCommit);
    assert.equal(await readFile(path.join(baseline, "app.txt"), "utf8"), "important work\n");
    const checkpoint = events.find((event) => event.checkpointTree);
    assert.equal(await git(baseline, ["log", "-1", "--format=%s"]),
      `Save work ${checkpoint.checkpointTree.slice(0, 12)}`);
    assert.ok(events.some((event) => event.stage === "message-fallback"));
    if (personalMember) {
      assert.equal(events.find((event) => event.stage === "message-fallback").code, "vibe64_team_ai_role_unconfigured");
    }
    assert.equal(saved.commitTitleExecutionProfile, null);
  });
}


test("shutdown requested by a dependent feature closes main and temporary routing admission", async (t) => {
  const provider = await controllerHarness();
  t.after(() => closeControllerHarness(provider));
  const { service, session } = await terminalServiceFixture(t, { store: {} }, { opencodeTerminalController: provider.controllerOptions });
  session.metadata.assistant_selection = provider.session.metadata.assistant_selection;
  session.metadata.assistant_routing = JSON.stringify({ mode: "junior" });
  await service.createTemporaryConversation(session.sessionId, { conversationId: "shutdown-chat" });
  const shutdown = await service.invalidateAgentRuntimes({ reason: "server-shutdown" });
  assert.notEqual(shutdown.ok, false, JSON.stringify(shutdown));
  const input = { messageId: "late-send", message: "Do not send this after shutdown.", submissionKind: "send" };
  await assert.rejects(service.sendAgentMessage(session.sessionId, input), /shutting down/);
  await assert.rejects(service.startTemporaryConversationTurn(session.sessionId, {
    ...input, conversationId: "shutdown-chat"
  }), /shutting down/);
  assert.equal(provider.promptCalls.length, 0);
});

test("server shutdown stops AI runtimes once, for every feature that asks for it", async (t) => {
  const provider = await controllerHarness();
  t.after(() => closeControllerHarness(provider));
  const { service } = await terminalServiceFixture(t, { store: {} }, { opencodeTerminalController: provider.controllerOptions });
  // Sessions, a host feature and Terminals' own close each make sure AI is
  // stopped before their cleanup; they share one stop and its one result.
  const [sessions, host] = await Promise.all([
    service.invalidateAgentRuntimes({ reason: "server-shutdown" }),
    service.invalidateAgentRuntimes({ reason: "server-shutdown" })
  ]);
  const closed = await service.close();
  assert.notEqual(sessions.ok, false, JSON.stringify(sessions));
  assert.equal(host, sessions);
  assert.equal(closed.agentResult, sessions);
});

test("purpose access sends a member's main chat to the owner and keeps their helpers on the team setup", async (t) => {
  const provider = await controllerHarness();
  t.after(() => closeControllerHarness(provider));
  const { service, session, root } = await terminalServiceFixture(t, { store: {} }, { opencodeTerminalController: provider.controllerOptions });
  const shared = { ...JSON.parse(provider.session.metadata.assistant_selection), selectionSource: "explicit" };
  const personal = { ...shared, modelProviderId: "personal", modelId: "personal-model" };
  session.metadata.assistant_selection = JSON.stringify(personal);
  session.metadata.assistant_routing = JSON.stringify({ mode: "junior" });
  await createAssistantRoutingStore({ systemRoot: path.join(root, "system") }).write({
    owner: { senior: personal, junior: shared, router: shared, quickHelper: shared }, nonOwner: { quickHelper: shared }
  }, 0);
  service.configureAssistantRuntime({
    listConnections: provider.controllerOptions.listConnections,
    resolveConnection: provider.controllerOptions.resolveConnection,
    readAssistantAccess: async ({ modelProviderId }) => ({ available: true, ownerOnly: modelProviderId === "personal", connectionIdentity: `connection:${modelProviderId}` })
  });
  const options = { vibe64User: { username: "member", role: "member" } };
  session.agentRuns = [{ active: true }];
  const active = await service.inspectAssistantAccess(session.sessionId, options);
  assert.equal(active.steering, true);
  assert.equal(active.canUse, false, "steering cannot substitute another model while a personal native turn is active");
  assert.equal(active.purposes.junior.approvalRequired, true);
  assert.equal(active.purposes.prompt_hint.effectiveSelection.modelId, shared.modelId);
  session.agentRuns = [];
  const idle = await service.inspectAssistantAccess(session.sessionId, options);
  assert.equal(idle.steering, false);
  assert.equal(idle.purposes.junior.approvalRequired, true);
  assert.equal(idle.purposes.auto.approvalRequired, true);
  assert.equal(provider.promptCalls.length, 0, "availability never sends work to a provider");
  service.configureAssistantRuntime({
    async resolveAssistantUser(actor) {
      assert.equal(actor.username, "member");
      throw Object.assign(new Error("The submitting user no longer has workspace access."), {
        code: "vibe64_assistant_actor_unavailable"
      });
    }
  });
  await assert.rejects(service.inspectAssistantAccess(session.sessionId, options), { code: "vibe64_assistant_actor_unavailable" });
  await assert.rejects(service.requireAssistantSelectionAccess(shared, options), { code: "vibe64_assistant_actor_unavailable" });
  assert.equal(provider.promptCalls.length, 0);
});

test("local-source Git work with a GitHub upstream needs no GitHub actor", async (t) => {
  const { service, session, project } = await terminalServiceFixture(t, { store: {} });
  // The session clone's origin is the local folder's own GitHub upstream.
  session.metadata.source_remote_url = "https://github.com/example/project.git";
  project.runProjectSourceExclusive = async (operation) => operation();
  // The fixture has no repository authority, so the check stops at the
  // repository owner, past the point where a GitHub actor would be required.
  await assert.rejects(service.checkSessionUpdates(session.sessionId), { code: "vibe64_session_save_context_incomplete" });
  assert.equal(session.metadata.session_git_command_actor_source_root, undefined);
});

test("retiring a recorded Save deletes its prepared ref while an assistant turn is active", async (t) => {
  const lock = agentWriteLockHarness();
  const { service, session, project, root } = await terminalServiceFixture(t, lock);
  const git = async (cwd, args) => (await execFileAsync("git", args, { cwd })).stdout.trim();
  const canonical = path.join(root, "canonical");
  await mkdir(canonical);
  await git(canonical, ["init", "--initial-branch=main"]);
  await git(canonical, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
    "commit", "--allow-empty", "-m", "base"]);
  const sourcePath = session.metadata.source_path;
  await rm(sourcePath, { recursive: true });
  await git(root, ["clone", "--quiet", canonical, sourcePath]);
  const baseCommit = await git(sourcePath, ["rev-parse", "HEAD"]);
  session.metadata.base_commit = baseCommit;
  project.readCurrentProject = async () => ({ slug: "test-project", repositoryMode: "local_source",
    sourceRoot: canonical, repository: { mode: "local_source", defaultBranch: "main" } });
  await git(sourcePath, ["update-ref", "refs/vibe64/save/fixture/prepared", baseCommit]);
  const digest = (await import("node:crypto")).createHash("sha256")
    .update(`${session.sessionId}\0recorded-save`).digest("hex").slice(0, 32);
  await git(sourcePath, ["update-ref", `refs/vibe64/save/${digest}/prepared`, baseCommit]);
  // The person sent a message right after Save finished.
  session.agentRuns = [{ id: "run", state: "active" }];
  const asked = lock.attempts.length;
  assert.deepEqual(await service.retireSessionWorkSave(session.sessionId, { operationId: "recorded-save" }), { ok: true });
  assert.equal(await git(sourcePath, ["for-each-ref", "--format=%(refname)", "refs/vibe64/save"]),
    "refs/vibe64/save/fixture/prepared");
  // It takes only the repository lock: the active turn's agent-write lock is never asked for.
  assert.deepEqual(lock.attempts.slice(asked).map((attempt) => attempt.operationName), ["session-repository-write"]);
  assert.equal(lock.held, false);
});

test("workspace readiness reloads the exact session without setup admission or writes", async (t) => {
  const lock = agentWriteLockHarness();
  const { service, session, runtime, project } = await terminalServiceFixture(t, lock);
  await execFileAsync("git", ["init", "--quiet"], { cwd: session.metadata.source_path });
  let runtimeReads = 0;
  let sessionReads = 0;
  let currentState = { status: "unconfigured" };
  project.createRuntime = async () => assert.fail("A readiness read uses a runtime without source inspection.");
  project.createRuntimeWithoutSource = async () => {
    runtimeReads += 1;
    return runtime;
  };
  runtime.getSession = async () => assert.fail("A readiness read reads the session without source inspection.");
  runtime.getSessionWithoutSource = async (sessionId) => {
    assert.equal(sessionId, session.sessionId);
    sessionReads += 1;
    return { ...session, workspaceSetup: currentState };
  };
  runtime.store.writeMetadataValue = async () => assert.fail("A readiness read must not write setup state.");
  assert.equal(await service.workspaceSetupIsPrepared(session.sessionId), true);
  currentState = { status: "failed" };
  assert.equal(await service.workspaceSetupIsPrepared(session.sessionId), false);
  currentState = { status: "required" };
  assert.equal(await service.workspaceSetupIsPrepared(session.sessionId), false);
  assert.equal(runtimeReads, 3);
  assert.equal(sessionReads, 3);
  assert.deepEqual(lock.attempts, []);
  await assert.rejects(service.workspaceSetupIsPrepared(""), { code: "vibe64_invalid_session_id" });
  assert.equal(runtimeReads, 3, "Invalid identity must not choose the current session.");
  runtime.getSession = async () => { throw Object.assign(new Error("Missing exact session"), { code: "vibe64_session_not_found" }); };
  runtime.getSessionWithoutSource = runtime.getSession;
  await assert.rejects(service.workspaceSetupIsPrepared("missing-session"), { code: "vibe64_session_not_found" });
});

test("workspace readiness verifies the current recipe and retains the original unconfigured fallback", async (t) => {
  const lock = agentWriteLockHarness();
  const { service, session, runtime } = await terminalServiceFixture(t, lock);
  const projectRoot = session.metadata.source_path;
  await execFileAsync("git", ["init", "--quiet"], { cwd: projectRoot });
  await initializeGenesisProject({ projectRoot });
  await addGenesisStack({ projectRoot, pieces: ["nodejs"] });
  const stackPath = path.join(projectRoot, "genesis/stack.md");
  const stack = await readFile(stackPath, "utf8");
  const configuredStack = `${stack}\n## Workspace setup\n\n- Prepare \`Initial recipe\` with \`nodejs\`: \`node\` \`initial.js\`\n`;
  await writeFile(stackPath, configuredStack);
  const initial = await inspectVibe64WorkspaceSetup({ projectRoot });
  assert.equal(initial.status, "ready");
  session.workspaceSetup = { status: "succeeded", recipeHash: initial.recipeHash };
  runtime.store.writeMetadataValue = async () => assert.fail("A readiness read must not persist inspected state.");
  assert.equal(await service.workspaceSetupIsPrepared(session.sessionId), true);
  const changedStack = configuredStack.replace(/## Workspace setup\n[\s\S]*?(?=\n## |$)/u,
    "## Workspace setup\n\n- Prepare `Changed recipe` with `nodejs`: `node` `changed.js`\n");
  assert.notEqual(changedStack, configuredStack);
  await writeFile(stackPath, changedStack);
  assert.equal(await service.workspaceSetupIsPrepared(session.sessionId), false);
  assert.equal(await readFile(stackPath, "utf8"), changedStack);
  assert.deepEqual(session.workspaceSetup, { status: "succeeded", recipeHash: initial.recipeHash });
  session.workspaceSetup = { status: "unconfigured" };
  assert.equal(await service.workspaceSetupIsPrepared(session.sessionId), false,
    "Unconfigured state cannot certify a configured recipe.");
  await rm(stackPath);
  assert.equal(await service.workspaceSetupIsPrepared(session.sessionId), true);
  assert.deepEqual(lock.attempts, []);
});

for (const method of ["runDetachedAgentChatTurn", "streamDetachedAgentChatTurn"]) {
  test(`${method} retains the original whole-turn Main lease and freshly admitted session`, async (t) => {
    const entered = deferred();
    const finish = deferred();
    let observed;
    const native = await controllerHarness({ withCommandBoundary: true, beforePrompt: async () => {
      assert.equal(lock.held, true);
      entered.resolve();
      await finish.promise;
    } });
    t.after(async () => {
      finish.resolve();
      await closeControllerHarness(native);
    });
    const lock = agentWriteLockHarness();
    const f = await terminalServiceFixture(t, lock, { assistantSelection: native.selection,
      opencodeTerminalController: native.controllerOptions });
    const stale = { ...f.session, metadata: { ...f.session.metadata, source_path: "/stale/source" } };
    f.service.configureAssistantRuntime({
      resolveConnection: native.controllerOptions.resolveConnection,
      listConnections: native.controllerOptions.listConnections,
      readAssistantAccess: async (input) => {
      observed = input;
      assert.equal(lock.held, true);
      return { available: true, ownerOnly: false };
    } });
    const running = f.service[method]("session-1", { prompt: "Keep the admitted detached work." },
      { runtime: f.runtime, session: stale });
    await entered.promise;
    assert.equal(lock.held, true);
    assert.equal(observed.session, f.session);
    const competing = await f.service[method]("session-1", { prompt: "Must not dispatch twice." }, { runtime: f.runtime });
    assert.equal(competing.code, "vibe64_agent_write_mode_busy");
    assert.equal(native.promptCalls.length, 1);
    finish.resolve();
    assert.equal((await running).ok, true);
    assert.equal(lock.held, false);
    assert.equal(lock.attempts[0].operationName, "agent-write-mode");
  });
}

test("detached helper execution keeps its original profile admission without a Main lease", async (t) => {
  const native = await controllerHarness({ withCommandBoundary: true });
  t.after(() => closeControllerHarness(native));
  const lock = agentWriteLockHarness();
  const f = await terminalServiceFixture(t, lock, { assistantSelection: native.selection,
    opencodeTerminalController: native.controllerOptions });
  f.service.configureAssistantRuntime({
    resolveConnection: native.controllerOptions.resolveConnection,
    listConnections: native.controllerOptions.listConnections,
    readAssistantAccess: async () => ({ available: true, ownerOnly: false }) });
  const options = { runtime: f.runtime, session: f.session, assistantSelection: native.selection };
  const profile = await f.service.resolveAgentExecutionProfile("session-1", {
    profileId: "helper", workloadId: "commit_title"
  }, options);
  assert.equal(lock.attempts.length, 0);
  for (const method of ["runDetachedAgentChatTurn", "streamDetachedAgentChatTurn"]) {
    const result = await f.service[method]("session-1", { executionProfile: profile, prompt: "Name the bounded work." }, options);
    assert.equal(result.ok, true);
    assert.equal(result.executionProfile.model, profile.model);
    assert.equal(lock.attempts.length, 0);
  }
});

test("detached Main failure releases admission and an inherited writer can run the same original operation", async (t) => {
  const native = await controllerHarness({ withCommandBoundary: true });
  t.after(() => closeControllerHarness(native));
  const f = await terminalServiceFixture(t, { store: {} }, { assistantSelection: native.selection,
    opencodeTerminalController: native.controllerOptions });
  f.service.configureAssistantRuntime({
    resolveConnection: native.controllerOptions.resolveConnection,
    listConnections: native.controllerOptions.listConnections,
    readAssistantAccess: async () => ({ available: true, ownerOnly: false }) });
  native.failPrompt(Object.assign(new Error("Controlled detached rejection."), { statusCode: 503 }));
  await assert.rejects(f.service.runDetachedAgentChatTurn("session-1", { prompt: "Reject this original native call." },
    { runtime: f.runtime }), { message: "Controlled detached rejection.", statusCode: 503 });
  const inherited = await runVibe64AgentWriteExclusive(f.runtime, "session-1", () =>
    f.service.streamDetachedAgentChatTurn("session-1", { prompt: "Run under the existing participant." }, { runtime: f.runtime }));
  assert.equal(inherited.acquired, true);
  assert.equal(inherited.value.ok, true);
  assert.equal(native.promptCalls.length, 2);
});

async function exclusiveSourceReadFixture(t, lock = agentWriteLockHarness(), options = {}) {
  const fixture = await terminalServiceFixture(t, lock, {
    assistantSelection: { engineId: "opencode", agentId: "build", modelProviderId: "opencode", modelId: "big-pickle",
      variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` },
    ...options
  });
  const { runProjectSourceExclusive } = await import("../../packages/vibe64-project/src/server/projectSourceMutationLock.js");
  fixture.project.runProjectSourceExclusive = (operation, lockOptions) =>
    runProjectSourceExclusive(fixture.runtime.stateRoot, operation, lockOptions);
  return fixture;
}

test("internal source read uses the exact clean worktree under original session then project admission", async t => {
  const lock = agentWriteLockHarness();
  const f = await exclusiveSourceReadFixture(t, lock);
  const source = f.session.metadata.source_path;
  await execFileAsync("git", ["init", "--quiet"], { cwd: source });
  await writeFile(path.join(source, "topic.txt"), "Committed author source.\n");
  await execFileAsync("git", ["add", "topic.txt"], { cwd: source });
  await execFileAsync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false",
    "-c", "user.name=Source read fixture", "-c", "user.email=source@example.invalid", "commit", "--quiet", "-m", "Pinned source"], { cwd: source });
  const head = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: source })).stdout.trim();
  const metadataBefore = JSON.stringify(f.session.metadata);
  let calls = 0;
  const snapshot = await f.service.runSessionSourceReadExclusive(f.session.sessionId, async context => {
    calls++;
    assert.equal(context.runtime, f.runtime);
    assert.equal(context.session, f.session);
    assert.equal(context.sourceRoot, source);
    assert.equal(lock.held, true);
    const owner = JSON.parse(await readFile(path.join(f.runtime.stateRoot, "locks/source-mutation.lock"), "utf8"));
    assert.equal(owner.operation, "read-session-source");
    assert.equal(owner.pid, process.pid);
    assert.equal((await execFileAsync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: context.sourceRoot })).stdout, "");
    assert.equal((await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: context.sourceRoot })).stdout.trim(), head);
    return readFile(path.join(context.sourceRoot, "topic.txt"), "utf8");
  });
  assert.equal(snapshot, "Committed author source.\n");
  assert.equal(calls, 1);
  assert.equal(lock.held, false);
  await assert.rejects(access(path.join(f.runtime.stateRoot, "locks/source-mutation.lock")), { code: "ENOENT" });
  assert.equal(JSON.stringify(f.session.metadata), metadataBefore);
  const failure = new Error("Snapshot validation refused.");
  await assert.rejects(f.service.runSessionSourceReadExclusive(f.session.sessionId, () => { throw failure; }), error => error === failure);
  assert.equal(lock.held, false);
  await assert.rejects(access(path.join(f.runtime.stateRoot, "locks/source-mutation.lock")), { code: "ENOENT" });
  assert.equal(await f.service.runSessionSourceReadExclusive(f.session.sessionId, () => "retry admitted"), "retry admitted");
  assert.equal((await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: source })).stdout.trim(), head);
  assert.equal((await execFileAsync("git", ["status", "--porcelain"], { cwd: source })).stdout, "");
  await assert.rejects(f.service.runSessionSourceReadExclusive("", () => assert.fail("Invalid ID must not select current source.")), { code: "vibe64_invalid_session_id" });
  await assert.rejects(f.service.runSessionSourceReadExclusive(f.session.sessionId, null), TypeError);
});

test("source read retains original active turn and native goal guards without stopping or reading source", async t => {
  // Reconciliation re-enters the original participant lease. The simple
  // contention harness cannot model that reentrancy and would await itself.
  const f = await exclusiveSourceReadFixture(t, { store: {} }, {
    assistantSelection: CODEX_SELECTION,
    codexAppServerProviderFactory: () => ({
      close() {}, async ensureAvailable() { throw new Error("Controlled status verification failure"); },
      async stopRuntime() { return { stopped: true, processExitVerified: true }; }
    })
  });
  for (const run of [
    { active: true, state: "active", runId: "working" },
    { active: false, state: "active", runId: "native-state" },
    { active: false, state: "completed", providerGoalStatus: "active", providerGoalThreadId: "goal-thread", providerThreadId: "goal-thread" }
  ]) {
    f.session.agentRuns = [run];
    await assert.rejects(f.service.runSessionSourceReadExclusive(f.session.sessionId, () => assert.fail("Active work must retain the source.")), {
      code: "vibe64_session_source_read_agent_active", retryable: true
    });
    assert.deepEqual(f.session.agentRuns, [run]);
  }
  f.session.agentRuns = [];
  await assert.rejects(access(path.join(f.runtime.stateRoot, "locks/source-mutation.lock")), { code: "ENOENT" });
});

test("source read and renewal admit a direct chat's waiting reply, which the next message would replace", async t => {
  const f = await exclusiveSourceReadFixture(t);
  f.session.metadata.assistant_routing_request = JSON.stringify({ schemaVersion: 8, mode: "senior", stage: "review", status: "complete",
    delivery: "pending", followup: { messageId: "followup-1" }, error: "Which colour should the button be?" });
  assert.equal(await f.service.runSessionSourceReadExclusive(f.session.sessionId, () => "admitted"), "admitted");
});

test("source read preserves pending routing, helper and replacement guards before source acquisition", async t => {
  const f = await exclusiveSourceReadFixture(t);
  const read = () => f.service.runSessionSourceReadExclusive(f.session.sessionId, () => assert.fail("Unfinished coordination must retain source."));
  for (const request of [{ schemaVersion: 8, status: "working", delivery: "routing" }, { schemaVersion: 8, status: "working", delivery: "pending", stage: "review" }, { status: "complete", helper: { conversationId: "helper-cleanup" } }]) {
    f.session.metadata.assistant_routing_request = JSON.stringify(request);
    await assert.rejects(read(), { code: "vibe64_assistant_routing_pending", retryable: true });
    assert.deepEqual(JSON.parse(f.session.metadata.assistant_routing_request), request);
  }
  delete f.session.metadata.assistant_routing_request;
  await f.runtime.store.writeSessionConversation(f.session.sessionId, "pending-review", {
    routingMetadata: { assistant_routing_request: JSON.stringify({ schemaVersion: 8, status: "working", delivery: "pending", stage: "review" }) }
  });
  try {
    await assert.rejects(read(), { code: "vibe64_assistant_routing_pending" });
    assert.equal(JSON.parse((await f.runtime.store.readSessionConversation(f.session.sessionId, "pending-review")).routingMetadata.assistant_routing_request).delivery, "pending");
  } finally { await f.runtime.store.deleteSessionConversation(f.session.sessionId, "pending-review"); }
  f.session.metadata.assistant_changeover = JSON.stringify({ replacement: { status: "preparing" } });
  await assert.rejects(read(), { code: "vibe64_conversation_replacement_pending" });
  f.session.metadata.assistant_changeover = JSON.stringify({ rewind: { completed: false } });
  await assert.rejects(read(), { code: "vibe64_conversation_rewind_pending" });
  delete f.session.metadata.assistant_changeover;
  await assert.rejects(access(path.join(f.runtime.stateRoot, "locks/source-mutation.lock")), { code: "ENOENT" });
});

test("source read refuses running setup, closing and unavailable managed source without a fallback", async t => {
  const f = await exclusiveSourceReadFixture(t);
  const read = () => f.service.runSessionSourceReadExclusive(f.session.sessionId, () => assert.fail("Unavailable source must not be read."));
  f.session.workspaceSetup = { status: "running" };
  assert.equal(f.service.workspaceSetupIsRunning(f.session.sessionId), false,
    "A saved running setup also needs explicit recovery; absence from this process is not completion.");
  await assert.rejects(read(), { code: "vibe64_session_source_read_setup_running", retryable: true });
  f.session.workspaceSetup = { status: "unconfigured" };
  f.session.metadata.session_closing_reason = "archiving";
  await assert.rejects(read(), { code: "vibe64_session_source_read_unavailable" });
  delete f.session.metadata.session_closing_reason;
  for (const change of [
    { source_removed: "yes" }, { source_path_authority: "untrusted" },
    { source_path: path.join(f.session.sessionRoot, "source") }
  ]) {
    const original = { ...f.session.metadata };
    Object.assign(f.session.metadata, change);
    await assert.rejects(read(), { code: "vibe64_session_source_root_missing" });
    f.session.metadata = original;
  }
  await assert.rejects(f.service.runSessionSourceReadExclusive("other-session", () => assert.fail("Exact session mismatch must not choose the selected source.")), {
    code: "vibe64_session_not_found"
  });
  f.runtime.getSession = async () => { throw Object.assign(new Error("Exact session missing"), { code: "vibe64_session_not_found" }); };
  f.runtime.getSessionWithoutSource = f.runtime.getSession;
  await assert.rejects(read(), { code: "vibe64_session_not_found" });
});

test("source read uses the original archive and renewal public admission fences", async t => {
  for (const state of ["archived", "renewal-quiesced"]) {
    const f = await exclusiveSourceReadFixture(t, { store: {} });
    if (state === "archived") {
      await f.runtime.store.writeStatus(f.session.sessionId, "archived");
      await f.runtime.store.publishSessionArchive(f.session.sessionId);
    } else {
      await f.runtime.store.quiesceSessionForRenewal({ sourceSessionId: f.session.sessionId,
        renewalId: "author-source-renewal", quiescedAt: "2026-10-08T00:00:00Z" });
    }
    await assert.rejects(f.service.runSessionSourceReadExclusive(f.session.sessionId, () => assert.fail("Retired or renewing source is not admissible.")), {
      code: state === "archived" ? "vibe64_session_archived" : "vibe64_session_renewal_quiesced"
    });
    await assert.rejects(access(path.join(f.runtime.stateRoot, "locks/source-mutation.lock")), { code: "ENOENT" });
  }
});

test("source read rechecks original active work after waiting for preparation", async t => {
  const contended = deferred();
  const f = await exclusiveSourceReadFixture(t, { store: {} }, {
    assistantSelection: CODEX_SELECTION,
    codexAppServerProviderFactory: () => ({ close() {}, async ensureAvailable() { throw new Error("Controlled connection failure"); },
      async stopRuntime() { return { stopped: true, processExitVerified: true }; } }),
    logger: { ...silentLogger, warn(event) { if (event.event === "vibe64.session_lock.contended") contended.resolve(event); } }
  });
  const entered = deferred();
  const release = deferred();
  const preparing = runVibe64AgentWriteExclusive(f.runtime, f.session.sessionId, async () => {
    entered.resolve(); await release.promise;
  }, { operation: "prepare-agent-session" });
  await entered.promise;
  const requested = f.service.runSessionSourceReadExclusive(f.session.sessionId, () => assert.fail("A turn admitted while waiting must prevent source capture.")).catch(error => error);
  try {
    const event = await contended.promise;
    assert.equal(event.owner.operation, "prepare-agent-session");
    assert.equal(event.waitMs, 10_000);
    f.session.agentRuns = [{ active: true, state: "active", runId: "started-during-source-wait" }];
  } finally { release.resolve(); await preparing; }
  assert.equal((await requested).code, "vibe64_session_source_read_agent_active");
  f.session.agentRuns = [];
  await assert.rejects(access(path.join(f.runtime.stateRoot, "locks/source-mutation.lock")), { code: "ENOENT" });
});

test("source read preserves the reconnection timeout", async t => {
  const f = await exclusiveSourceReadFixture(t, { store: {} });
  const read = () => f.service.runSessionSourceReadExclusive(f.session.sessionId, () => assert.fail("No source work is admitted after timeout."));
  f.runtime.store.runSessionExclusive = async (_id, _name, _operation, options) => {
    assert.equal(options.waitMs, 10_000);
    assert.equal(options.operation, "read-session-source");
    return { acquired: false, value: null, blockingOperation: "prepare-agent-session" };
  };
  await assert.rejects(read(), {
    code: "vibe64_agent_write_mode_busy", retryable: true,
    message: "The assistant is still reconnecting. Wait until it is ready, then try again.",
    details: { blockingOperation: "prepare-agent-session" }
  });
});


test("captured practice control cannot admit fresh user work or session and repository creation", async t => {
  const { createStudioProjectContext } = await import("../../packages/vibe64-core/src/server/studioProjectContext.js");
  const { captureProjectRequestContext } = await import("../../packages/vibe64-core/src/server/projectRequestContext.js");
  const { createSessionsService: createSessions } = await import("./vibe64SessionsTestHelpers.js");
  const { createManagedProjectRepositoryService } = await import("../../packages/vibe64-project/src/server/managedRepository.js");
  const lock = agentWriteLockHarness();
  const f = await terminalServiceFixture(t, lock, { assistantSelection: CODEX_SELECTION,
    codexAppServerProviderFactory: () => assert.fail("No denied user work may open a native provider.") });
  const working = path.join(f.root, "working");
  await mkdir(working);
  const core = createStudioProjectContext({ env: process.env, explicitTargetRoot: working, explicitSystemRoot: path.join(f.root, "practice-system"),
    explicitManagedSourceRoot: path.join(f.root, "practice-source"), home: f.root, runtimeProfile: { local: true } });
  const actor = { uid: 42, username: "learner" };
  const training = { schemaVersion: 2, learnerKey: Buffer.from("42").toString("base64url"),
    practiceId: "12345678-1234-4234-8234-123456789abc",
    pin: { course: { courseId: "intro-course", release: "0.1.0" },
      topic: { schemaVersion: 1, topicId: "intro-topic", release: "0.1.0", repository: "example/learn-intro",
        commit: "b".repeat(40), topicHash: "a".repeat(64) }, lesson: { code: "INTRO-01", hash: "c".repeat(64) } },
    exercise: { kind: "bundled", sourcePath: "training/exercises/app" } };
  const slug = `training-${training.practiceId.replaceAll("-", "")}`;
  let control;
  await core.runWithPracticeProjectScope({ actor, training, access: "create" }, async () => {
    await core.createWorkspaceProjectRecord({ slug, training });
    control = captureProjectRequestContext();
  });
  const sessions = createSessions({ project: f.project, terminals: f.service,
    initializeModelRouting: () => assert.fail("Denied creation must not initialize routing.") });
  const repository = createManagedProjectRepositoryService({ projectContext: core, project: f.project,
    configureProject: () => assert.fail("Denied creation must not configure or clean a project."),
    initializeManagedProject: () => assert.fail("Denied creation must not initialize a repository.") });
  await runWithProjectRequestContext(control, async () => {
    const denied = { code: "vibe64_practice_effect_admission_required" };
    for (const request of [
      () => f.service.sendAgentMessage("session-1", { message: "new user request" }),
      () => f.service.runDetachedAgentChatTurn("session-1", { message: "new temporary request" }),
      () => f.service.streamDetachedAgentChatTurn("session-1", { message: "new streamed request" }),
      () => f.service.updateAgentGoal("session-1", { action: "set", objective: "new goal" }),
      () => f.service.updateAgentGoal("session-1", { action: "resume" }),
      () => Promise.resolve().then(() => f.service.startAgentTerminal("session-1")),
      () => Promise.resolve().then(() => f.service.writeAgentTerminal("session-1", "terminal", "new command")),
      () => repository.createManagedGitProject({ slug, training })
    ]) await assert.rejects(request, denied);
    const result = await sessions.createSession({ vibe64User: actor }, { sessionId: "new-denied-session" });
    assert.equal(result.ok, false);
    assert.equal(result.code, denied.code);
    assert.equal(lock.held, false);
    assert.equal(lock.attempts.length, 0, "Denial precedes all native/write admission or routing effects.");
    assert.equal((await core.readWorkspaceProjectState({ slug })).metadata.training.practiceId, training.practiceId);
    assert.equal(f.session.metadata.agent_identity_conversation_id, "pre-existing-thread");
  });
});


test("Codex service retirement preserves an archived family before deletion and refuses current or foreign successors", async t => {
  const rows = new Map();
  const operations = [];
  let children = ["current-thread"];
  let preservationCalls = 0;
  let f;
  const provider = {
    async ensureAvailable() { return { ok: true }; },
    close() {},
    async stopRuntime() { return { processExitVerified: true, stopped: true }; },
    async startThread() { assert.fail("Storage inspection must not start a native thread"); },
    async resumeThread() { assert.fail("Storage inspection must not resume native work"); },
    async sendTurn() { assert.fail("Storage inspection must not make inference"); },
    async listNativeThreadsForCwd(directory) {
      return [...rows.values()].filter(row => row.cwd === directory).map(row => row.id);
    },
    async listThreadDescendants(id) { return rows.has(id) ? children : []; },
    async nativeThreadExists(id) { return rows.has(id); },
    async readThreadStatus(id) {
      if (!rows.has(id)) throw Object.assign(new Error(`thread not loaded: ${id}`), {
        code: -32600, method: "thread/read"
      });
      return { raw: rows.get(id) };
    },
    async exportThreadHistory(id, emit) {
      operations.push(`export:${id}`);
      await emit({ type: "thread", thread: rows.get(id), text: [] });
      await emit({ type: "item", text: [{ role: "assistant", text: `Preserved ${id}`, branchId: id }] });
      return { revision: "a".repeat(64) };
    },
    async deleteThread(id) {
      assert.equal(id, "parent-thread");
      for (const familyId of [id, ...children]) {
        assert.match(await f.runtime.store.readArtifact("session-1", `native/${familyId}.chat.jsonl`),
          new RegExp(`Preserved ${familyId}`), "Every native family export must be published before deletion");
        assert.equal(await readFile(rows.get(familyId).path, "utf8"), `Rollout ${familyId}\n`);
      }
      operations.push(`delete:${id}`);
      for (const familyId of [id, ...children]) {
        await rm(rows.get(familyId).path);
        rows.delete(familyId);
      }
    }
  };
  f = await terminalServiceFixture(t, agentWriteLockHarness(), {
    assistantSelection: CODEX_SELECTION, codexAppServerProviderFactory: () => provider
  });
  const workdir = f.session.metadata.source_path;
  for (const id of ["parent-thread", "child-thread", "current-thread", "foreign-thread"]) {
    const nativePath = path.join(f.root, "codex-home", ".codex", "sessions", `${id}.jsonl`);
    await mkdir(path.dirname(nativePath), { recursive: true });
    await writeFile(nativePath, `Rollout ${id}\n`);
    rows.set(id, { id, cwd: id === "foreign-thread" ? `${workdir}-foreign` : workdir,
      historyMode: "paginated", path: nativePath, updatedAt: 1, status: { type: "idle" } });
  }
  await f.runtime.store.writeMetadataValue("session-1", "codex_conversation_id", "current-thread");
  await f.runtime.store.writeMetadataValue("session-1", "assistant_changeover", JSON.stringify({
    retiredConversations: [{ conversationId: "parent-thread", workdir, modelProviderId: "openai",
      assistantSelection: CODEX_SELECTION }]
  }));
  const input = { engineId: "codex", conversationId: "parent-thread" };
  const refusePreservation = () => { preservationCalls++; assert.fail("An unowned family must not reach preservation"); };
  await assert.rejects(f.service.retireAgentConversationHistory("session-1", input, {
    runtime: f.runtime, beforeDelete: refusePreservation
  }), /include a current Vibe64 conversation/);
  assert.equal(preservationCalls, 0);
  assert.deepEqual(operations, []);
  children = ["foreign-thread"];
  await assert.rejects(f.service.retireAgentConversationHistory("session-1", input, {
    runtime: f.runtime, beforeDelete: refusePreservation
  }), /idle native family in the exact saved directory/);
  assert.equal(preservationCalls, 0);
  assert.deepEqual(operations, []);
  children = ["child-thread"];
  rows.get("child-thread").status.type = "active";
  await assert.rejects(f.service.retireAgentConversationHistory("session-1", input, {
    runtime: f.runtime, beforeDelete: refusePreservation
  }), /idle native family/);
  rows.get("child-thread").status.type = "idle";
  assert.equal(preservationCalls, 0);
  assert.deepEqual(operations, []);
  await f.runtime.store.writeStatus("session-1", "archived");
  await f.runtime.store.publishSessionArchive("session-1");
  await rm(workdir, { recursive: true });
  const inventory = await f.service.scanAgentConversationStorage("session-1", { runtime: f.runtime });
  const candidate = inventory.conversations.find(row => row.conversationId === "parent-thread");
  assert.ok(candidate);
  assert.equal(candidate.tracked, true);
  const failedSink = new Error("Preservation disk is unavailable");
  await assert.rejects(f.service.retireAgentConversationHistory("session-1", candidate, {
    runtime: f.runtime, beforeDelete: async ({ exportConversation }) => {
      await exportConversation("parent-thread", async () => { throw failedSink; });
    }
  }), error => error === failedSink);
  assert.equal(rows.size, 4, "A failed preservation must retain every native conversation");
  assert.equal(operations.some(operation => operation.startsWith("delete:")), false);
  operations.length = 0;
  const result = await f.service.retireAgentConversationHistory("session-1", candidate, {
    runtime: f.runtime,
    beforeDelete: async ({ archived, session, conversations, exportConversation, publishArtifacts }) => {
      assert.equal(archived, true);
      assert.equal(session.status, "archived");
      assert.deepEqual(conversations.map(row => row.conversationId), ["child-thread", "parent-thread"]);
      await assert.rejects(exportConversation("current-thread", async () => {}), /outside the inspected preservation scope/);
      for (const row of conversations) {
        const records = [];
        await exportConversation(row.conversationId, async record => records.push(record));
        const sourcePath = path.join(f.root, `${row.conversationId}.preserved.jsonl`);
        await writeFile(sourcePath, records.map(JSON.stringify).join("\n") + "\n");
        await publishArtifacts([{ relativePath: `native/${row.conversationId}.chat.jsonl`, sourcePath }]);
        operations.push(`published:${row.conversationId}`);
      }
      return { preserved: true, exclusive: true };
    }
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.conversationIds, ["child-thread", "parent-thread"]);
  assert.deepEqual([...rows.keys()], ["current-thread", "foreign-thread"]);
  assert.equal(operations.filter(operation => operation.startsWith("delete:")).length, 1);
  for (const id of ["child-thread", "parent-thread"]) {
    assert.ok(operations.indexOf(`published:${id}`) < operations.indexOf("delete:parent-thread"));
    assert.match(await f.runtime.store.readArtifact("session-1", `native/${id}.chat.jsonl`), new RegExp(`Preserved ${id}`));
  }
  for (const id of ["current-thread", "foreign-thread"]) {
    assert.equal(await readFile(rows.get(id).path, "utf8"), `Rollout ${id}\n`, "Unrelated native histories must remain untouched");
  }
  await assert.rejects(access(workdir), { code: "ENOENT" });
});


test("a Main or temporary send refused while the agent-write lock is busy is a definite not-sent conflict", async (t) => {
  const { AppError } = await import("@jskit-ai/kernel/server/runtime");
  const lock = agentWriteLockHarness({ holdFirst: true });
  const { service, session } = await terminalServiceFixture(t, lock);
  const preparing = service.prepareWorkspaceSetup(session.sessionId, { retry: true });
  await lock.firstEntered;
  const sends = [
    ["main-while-busy", () => service.sendAgentMessage(session.sessionId,
      { messageId: "main-while-busy", message: "Say OK." }, { lockWaitMs: 0 })],
    ["temporary-while-busy", () => service.startTemporaryConversationTurn(session.sessionId,
      { conversationId: "chat", messageId: "temporary-while-busy", message: "Say OK." }, { lockWaitMs: 0 })]
  ];
  for (const [messageId, send] of sends) {
    // Without a status this was an unhandled 500 the chat could never confirm.
    await assert.rejects(send(), (error) => {
      assert.equal(error instanceof AppError, true);
      assert.equal(error.status, 409);
      assert.equal(error.code, "vibe64_agent_write_mode_busy");
      assert.equal(error.message, "Another assistant operation is starting. Try again in a moment.");
      assert.deepEqual(error.details, { delivery: { status: "not-sent", messageId } });
      return true;
    });
  }
  lock.releaseFirst();
  await preparing;
});

test("a message proven not sent returns a definite rejection so the chat shows it instead of an uncertain receipt", async t => {
  const { AppError } = await import("@jskit-ai/kernel/server/runtime");
  // The retired Learning capture hook was this test's injection point; a
  // proven not-sent failure while routing reads the session now supplies it.
  let problem;
  const f = await terminalServiceFixture(t, agentWriteLockHarness(), {
    codexAppServerProviderFactory() { assert.fail("A rejected message cannot reach a native provider"); }
  });
  const input = { messageId: "full-before-native", message: "Continue." };
  f.runtime.getSession = async () => { throw problem; };
  f.runtime.getSessionWithoutSource = f.runtime.getSession;
  const send = () => f.service.sendAgentMessage(f.session.sessionId, input, { runtime: f.runtime });
  const delivery = { status: "not-sent", messageId: input.messageId };
  problem = Object.assign(new Error("The assistant's memory is too full to receive this conversation."), {
    code: "vibe64_assistant_context_full", statusCode: 409, delivery: "not-sent"
  });
  await assert.rejects(send(), error => {
    assert.equal(error instanceof AppError, true);
    assert.equal(error.status, 409);
    assert.equal(error.code, "vibe64_assistant_context_full");
    assert.equal(error.message, problem.message);
    assert.deepEqual(error.details, { delivery });
    return true;
  });
  // Shared conversation protocol rejections keep their code: the browser's
  // finished-turn steering fallback recognizes it by that code.
  problem = Object.assign(new Error("That turn has finished. Send this as a new request."), {
    code: "conversation_steer_turn_finished", statusCode: 409, delivery: "not-sent"
  });
  await assert.rejects(send(), error => {
    assert.equal(error.status, 409);
    assert.equal(error.code, "conversation_steer_turn_finished");
    assert.equal(error.message, problem.message);
    assert.deepEqual(error.details, { delivery });
    return true;
  });
  problem = Object.assign(new Error("private storage path /srv/secret"), { statusCode: 500, delivery: "not-sent" });
  await assert.rejects(send(), error => {
    assert.equal(error.status, 422);
    assert.equal(error.code, "vibe64_assistant_message_not_sent");
    assert.doesNotMatch(error.message, /secret/u);
    assert.deepEqual(error.details, { delivery });
    return true;
  });
});
