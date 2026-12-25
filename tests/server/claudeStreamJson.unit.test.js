import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { assistantGoalManagementMessage } from "@local/vibe64-runtime/shared/assistantRouting";
import { WORK_IN_PARALLEL_LINE } from "@local/vibe64-runtime/shared/assistantFinishing";
import { prepareSessionDetachedConversationRun, prepareSessionDetachedConversationCleanup, createSessionConversationBinding, prepareSessionConversationActivity, prepareSessionConversationRenewal, prepareSessionConversationCreation, prepareSessionConversationReadiness, prepareSessionConversationSettings, prepareSessionConversationDisposal, prepareProjectConversationCleanup, prepareConversationRuntimeInvalidation, prepareConversationReconciliation, prepareSessionConversationRenewalProof } from "../../packages/vibe64-terminals/src/server/mainConversationBinding.js";
import { closeAssistantForChangeover } from "../../packages/vibe64-terminals/src/server/assistantChangeover.js";
import { zapHandover } from "../../packages/vibe64-terminals/src/shared/conversationZap.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { rmSync } from "node:fs";
import { mkdtemp, rm, readFile, writeFile, mkdir, open } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { __testables as claudeCodeProcessTestables, createClaudeCodeProcess } from "../../packages/vibe64-terminals/src/server/claudeCodeProcess.js";
import { claudeHistoryPath, readClaudeHistory } from "@jskit-ai/assistant-core/server/claude-history";
import { createClaudeConversationHost as createNativeClaudeSessionAgentProvider } from "../../packages/vibe64-terminals/src/server/agent/providers/claudeConversationHost.js";
import { claudeNativeMessageId as nativeMessageId } from "@jskit-ai/assistant-core/server/claude-turn";
import { createSessionAgentManager } from "../../packages/vibe64-terminals/src/server/agent/sessionAgentManager.js";
import { __testables as sessionRenewalHandoverTestables, sessionRenewalManualHandoverTemplate } from "../../packages/vibe64-terminals/src/server/sessionRenewalHandover.js";
import { readClaudeCodeAuthStatus } from "../../packages/studio-terminal-core/src/server/claudeRuntime.js";
import { __testables as claudeConversationAccountsTestables, createClaudeConversationAccounts } from "../../packages/vibe64-terminals/src/server/claudeConversationAccounts.js";
import { assertCanUseVibe64Assistant } from "../../packages/vibe64-runtime/src/shared/assistantAccess.js";
import { __testables as assistantSelectionTestables, defineVibe64AssistantCapabilities, defineVibe64AssistantSelection, resolveVibe64AssistantSelection } from "../../packages/vibe64-runtime/src/shared/assistantSelection.js";
import { TEST_MACHINE_CHECKS_INSTRUCTION, vibe64DriverInputFromRegistry } from "../../packages/vibe64-genesis/src/server/promptContext.js";
import { assertPagesGuidance } from "../fixtures/pagesGuidanceRules.js";
import { assertPlanCommandGuidance } from "../fixtures/planCommandGuidanceRules.js";
import { createConversationRuntime } from "@jskit-ai/assistant-core/server/conversation";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { createService as createTerminalService } from "../../packages/vibe64-terminals/src/server/service.js";
import { LIMIT_RESET_MARGIN_MS } from "../../packages/vibe64-terminals/src/server/serviceGoalLimitReset.js";
import { TURN_RESUME_LOOP_WINDOW_MS } from "../../packages/vibe64-terminals/src/server/turnInterruptions.js";
import { terminalsServiceCollaborators } from "../fixtures/terminalsServiceCollaborators.js";
import { createAssistantRoutingStore } from "@local/vibe64-core/server/assistantRoutingStore";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { currentProjectActionRequestMeta, runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { ACTION_READ_CONVERSATION_CONTEXT, createSessionActions } from "../../packages/vibe64-sessions/src/server/sessionActions.js";
import { createSessionsService as createSessionService, sendFollowed, withMainChatOperations } from "./vibe64SessionsTestHelpers.js";
import { eventually } from "./eventually.js";
import { recordChildProcessStarts } from "./childProcessStarts.js";
import { createTerminalActions } from "../../packages/vibe64-terminals/src/server/terminalActions.js";
import { mainConversationId } from "../../packages/vibe64-sessions/src/shared/conversationIdentity.js";
import { createSessionChangedPublisher } from "../../packages/vibe64-core/src/server/sessionRealtimeEvents.js";
import { agentTurnRealtimeOverlayFromPayload } from "../../src/lib/vibe64AgentTurnRealtimeOverlay.js";
import { sessionAgentManagerDefaults } from "../fixtures/sessionAgentManagerDefaults.js";
import process from "node:process";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { steerReplyLine, withSteerReplyRequest } from "../../packages/vibe64-terminals/src/server/steerReplies.js";

// The server configures the Studio project context before any feature reads it.
configureStudioProjectContext({ env: process.env });
// What the host and the real child processes these tests start get as their environment: PATH, to find node, and what a
// test names. The shell's own ANTHROPIC_*, CLAUDE_* and VIBE64_* variables never reach them.
const fixtureEnv = extra => ({ PATH: process.env.PATH, ...extra });

const { claudeCodeArguments } = claudeCodeProcessTestables;
// What Claude reads ahead of the person's message when it arrives while Claude works.
// How to answer it is the reply line routing adds after the message (steerReplies.js).
const PERSON_STEER_LABEL = "[The person sent this while you were working. It is them talking to you, not a tool result or " +
  "a background notice.]";
const { sessionRenewalHandoverHash } = sessionRenewalHandoverTestables;
const { claudeCapabilities } = claudeConversationAccountsTestables;
const { VIBE64_ASSISTANT_SELECTION_ERROR_CODES } = assistantSelectionTestables;

/** A provider's key, where the editor keeps it: in its private state, which no session, agent or Preview reads. */
async function writeKey(f, engineId, providerId, connection) {
  const file = path.join(f.providerOptions.systemRoot, "editor-private", "ai-connections", engineId, providerId, "connection.json");
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(connection));
}

test("Claude subscription launch preserves native auth and makes helper tools unavailable", () => {
  const args = claudeCodeArguments({ sessionId: "session", resume: true, model: "sonnet", effort: "high", toolFree: true });
  assert.ok(args.includes("--resume"));
  assert.ok(args.includes("stream-json"));
  assert.equal(args[args.indexOf("--thinking-display") + 1], "summarized");
  assert.equal(claudeCodeArguments({ terminal: true }).includes("--thinking-display"), false);
  assert.equal(args.includes("--bare"), false);
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.equal(args.includes("bypassPermissions"), false);
  const mainArgs = claudeCodeArguments({ sessionId: "session", resume: true });
  const settings = JSON.parse(mainArgs[mainArgs.indexOf("--settings") + 1]);
  assert.equal(settings.includeGitInstructions, false);
  assert.equal(settings.bashEditDiffEnabled, false, "native edit diffs cannot use managed Git and would watch the whole tree");
  assert.ok(settings.hooks.PreToolUse.length, "managed command admission remains installed");
  // 12 Dec 2026: every Read and Bash call, a helper agent's too, goes to the session's read log from Claude Code's own
  // PostToolUse hook, never read back from its transcript format (readCoverage/readCoverageHooks.js).
  assert.deepEqual(settings.hooks.PostToolUse.map((hook) => hook.matcher), ["Read|Bash"]);
  assert.match(settings.hooks.PostToolUse[0].hooks[0].command, /agentSessionCommandHook\.js'? '?claude'?$/u);
  assert.ok(settings.permissions.deny.includes("ScheduleWakeup"), "a chat's agent never schedules its own wakeups");
});

test("Claude's live model and effort catalog fits the shared assistant selection contract", () => {
  const catalog = claudeCapabilities({ models: [{ value: "sonnet", displayName: "Sonnet", supportedEffortLevels: ["low", "high"] }] }, true);
  assert.equal(defineVibe64AssistantCapabilities(catalog).engineId, "claude");
  assert.equal(catalog.defaults.variantId, "high");
  assert.equal(catalog.modelProviders[0].models[0].variants[0].label, "Low");
});

test("Claude Code names the Claude plan as AI Accounts does, so a missing sign-in asks to connect Claude", () => {
  const catalog = claudeCapabilities({}, false, []);
  const names = Object.fromEntries(catalog.modelProviders.map(({ id, label }) => [id, label]));
  assert.equal(names.anthropic, "Claude");
  assert.equal(names.deepseek, "DeepSeek");
  assert.throws(() => resolveVibe64AssistantSelection(catalog, { engineId: "claude", modelProviderId: "anthropic" }), {
    code: VIBE64_ASSISTANT_SELECTION_ERROR_CODES.CONNECTION_REQUIRED,
    message: "Connect Claude before creating or continuing this session."
  });
});

test("a disconnected Claude plan or DeepSeek key is refused naming it as AI Accounts does", async () => {
  const accounts = createClaudeConversationAccounts({ owner: { createAccountQueries: () => ({}) },
    providerConnections: {
      connectionFor: async () => null,
      list: async () => { throw new Error("An access check reads only its own provider's connection."); }
    }, connectionStatus: async () => false });
  for (const [modelProviderId, account] of [["anthropic", "Claude"], ["deepseek", "DeepSeek"]]) {
    const access = await accounts.assistantAccess({ assistantSelection: { engineId: "claude", modelProviderId } });
    assert.throws(() => assertCanUseVibe64Assistant(access), {
      code: "vibe64_assistant_connection_unavailable",
      message: `${account} isn't connected. Reconnect it in AI Accounts or choose another model.`
    });
  }
});

const fixtureRuntimeOwners = Symbol("Claude fixture runtime owners");

// Preserve the original fixture call shape while exercising the same manager and
// common runtime used by the application. Original low-level retained cases use
// the actual native owner and acquire function supplied by its existing binding.
// Product scoped admission remains covered by manager/Temporary integration.
function createClaudeSessionAgentProvider(options) {
  const { [fixtureRuntimeOwners]: owners, ...nativeOptions } = options;
  let provider;
  const conversations = options.conversationRuntime || createConversationRuntime({
    authorize: ({ context, conversationId }) => context.sessionId === conversationId,
    host: { env: fixtureEnv(), nativeTools: true, conversation: ({ id, context, input, options, operation }) => operation === "runDetachedConversation"
      ? prepareSessionDetachedConversationRun(provider, id, context, input, options) : operation === "releaseRenewalPredecessorProcessExitProof"
      ? prepareSessionConversationRenewalProof(provider, id, context, input, operation) : operation === "interruptDetachedConversation" || operation === "deleteDetachedConversation"
      ? prepareSessionDetachedConversationCleanup(provider, id, context, input,
        operation === "interruptDetachedConversation" ? "interruptDetachedChatTurn" : "deleteDetachedChatThread") : operation === "inspectTemporaryActivity"
      ? prepareSessionConversationActivity(provider, id, context) : operation === "generateRenewalHandover" || operation === "seedRenewalHandover"
      ? prepareSessionConversationRenewal(provider, id, context, input) : operation === "reconcileSessions"
      ? prepareConversationReconciliation(provider, context, input, options) : operation === "closeProject"
      ? prepareProjectConversationCleanup(provider, context, input) : operation === "invalidateRuntimes" || operation === "beginShutdown"
      ? prepareConversationRuntimeInvalidation(provider, context, input) : operation === "create"
      ? prepareSessionConversationCreation(provider, id, context, input) : operation === "ensure"
      ? prepareSessionConversationReadiness(provider, id, context) : operation === "updateSettings"
      ? prepareSessionConversationSettings(provider, id, context) : operation === "dispose"
      ? prepareSessionConversationDisposal(provider, id, context, input) : createSessionConversationBinding(provider, id, {
      ...context, prepareInput: (input, current) => current.prepareInput ? current.prepareInput(input) : input
    }) }
  });
  provider = createNativeClaudeSessionAgentProvider({ env: fixtureEnv(), logger: silentLogger, trackShutdownWork: work => work, ...nativeOptions, conversationRuntime: conversations,
    runNativeDetachedConversation: request => conversations.runNativeDetachedConversation(request),
    publishConversation: options.publishConversation || (event => conversations.publishNative(event)) });
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, conversationRuntime: conversations, defaultProviderId: "claude",
    providers: [provider], readAssistantAccess: async () => ({ available: true, ownerOnly: false }) });
  async function retainedNative(context, input) {
    const opening = context.assistantScope ? { ...context,
      scopedConversationId: String(input.conversationId || input.threadId || "").trim()
    } : context;
    return (await createSessionConversationBinding(provider, context.sessionId, opening)).native;
  }

  async function readConversation(context, input = {}) {
    const { owner: conversations } = await retainedNative(context, input);
    const entry = await conversations.acquire(context, input.conversationId || input.threadId);
    return conversations.read(entry, input);
  }

  async function startConversationTurn(context, input = {}) {
    const { owner: conversations } = await retainedNative(context, input);
    const entry = await conversations.acquire(context, input.conversationId || input.threadId, { operation: "start", input });
    return conversations.startTurn(entry, input);
  }

  async function waitForConversationTurn(context, input = {}) {
    const { owner: conversations } = await retainedNative(context, input);
    const entry = await conversations.acquire(context, input.conversationId || input.threadId);
    return conversations.wait(entry, input, { context, acquire: conversations.acquire });
  }

  function stopConversation(context, input) {
    return conversations.interruptNativeDetachedConversation({ id: context.sessionId, context, input });
  }

  function deleteConversation(context, input) {
    return conversations.deleteNativeDetachedConversation({ id: context.sessionId, context, input });
  }


  const facade = { ...provider, manager,
    open: context => conversations.open({ id: context.sessionId, context }),
    hasActiveTemporaryConversation: context => provider.projectConversationResult("hasActiveTemporaryConversation", () =>
      conversations.inspectNativeTemporaryActivity({ id: context.sessionId, context })),
    generateSessionRenewalHandover: (context, input) => conversations.generateNativeRenewalHandover({ id: context.sessionId, context, input }),
    seedSessionRenewalHandover: (context, input) => conversations.seedNativeRenewalHandover({ id: context.sessionId, context, input }),
    reconcileSessions: (context, sessions, options) => conversations.reconcileNativeSessions({ context, sessions, options }),
    closeProject: (context, input) => conversations.closeNativeProject({ context, input }),
    invalidateRuntimes: (context, input) => conversations.invalidateNativeRuntimes({ context, input }),
    createConversation: (context, input) => conversations.createNativeConversation({ id: context.sessionId, context, input }),
    readConversation, startConversationTurn, waitForConversationTurn, stopConversation, deleteConversation,
    async closeSession(context) {
      return (await conversations.disposeNative(provider.prepareConversationRequest("closeSession", context))).result;
    },
    ensureSession: context => manager.ensureSession(context.sessionId, context),
    updateSessionSettings: (context, input) => manager.updateSessionSettings(context.sessionId, input, context),
    sendMessage: (context, input) => manager.sendMessage(context.sessionId, input, context),
    sessionState: context => manager.sessionState(context.sessionId, context),
    inspectMessageAdmission: (context, input) => manager.inspectMessageAdmission(context.sessionId, input, context),
    interruptTurn: (context, input) => manager.interruptTurn(context.sessionId, input, context),
    readGoal: context => manager.readGoal(context.sessionId, context),
    updateGoal: (context, input) => manager.updateGoal(context.sessionId, input, context)
  };
  if (!options.conversationRuntime) owners?.push({ provider: facade, conversations });
  return facade;
}

function scopedProvider(options) {
  let provider;
  const conversations = createConversationRuntime({
    authorize: ({ context, conversationId }) => context.sessionId === conversationId,
    host: { conversation: ({ id, context, input, options, operation }) => operation === "interruptDetachedConversation" || operation === "deleteDetachedConversation"
      ? prepareSessionDetachedConversationCleanup(provider, id, context, input,
        operation === "interruptDetachedConversation" ? "interruptDetachedChatTurn" : "deleteDetachedChatThread") : operation === "inspectTemporaryActivity"
      ? prepareSessionConversationActivity(provider, id, context) : operation === "generateRenewalHandover" || operation === "seedRenewalHandover"
      ? prepareSessionConversationRenewal(provider, id, context, input) : operation === "reconcileSessions"
      ? prepareConversationReconciliation(provider, context, input, options) : operation === "closeProject"
      ? prepareProjectConversationCleanup(provider, context, input) : operation === "invalidateRuntimes" || operation === "beginShutdown"
      ? prepareConversationRuntimeInvalidation(provider, context, input) : operation === "create"
      ? prepareSessionConversationCreation(provider, id, context, input) : operation === "ensure"
      ? prepareSessionConversationReadiness(provider, id, context) : operation === "updateSettings"
      ? prepareSessionConversationSettings(provider, id, context) : operation === "dispose"
      ? prepareSessionConversationDisposal(provider, id, context, input) : createSessionConversationBinding(provider, id, context) }
  });
  provider = createClaudeSessionAgentProvider({ ...options, conversationRuntime: conversations });
  options[fixtureRuntimeOwners]?.push({ provider, conversations });
  return provider;
}

// A hook a test registers after its fixture can still take a session lock in a
// removed root; the finished process removes every fixture root once more.
const fixtureRoots = new Set();
process.once("exit", () => {
  for (const root of fixtureRoots) rmSync(root, { recursive: true, force: true });
});

async function fixture(t, { scopedConversations = false, afterCompaction, quietWaits } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-claude-provider-test-"));
  fixtureRoots.add(root);
  const owners = [];
  t.after(async () => {
    const failures = [];
    for (const { provider, conversations } of [...owners].reverse()) {
      try { await provider.closeProject(); } catch (error) { failures.push(error); }
      try { await conversations.close(); } catch (error) { failures.push(error); }
    }
    await rm(root, { recursive: true, force: true });
    if (failures.length) throw new AggregateError(failures, "Claude fixture cleanup failed.");
  });
  const selection = { engineId: "claude", agentId: "claude", modelId: "sonnet", modelProviderId: "anthropic", variantId: "high", catalogRevision: `sha256:${"a".repeat(64)}` };
  const workdir = path.join(root, "sessions", "active", "test", "source");
  await mkdir(workdir, { recursive: true });
  const git = (...args) => execFileSync("git", args, { cwd: workdir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "--initial-branch=main");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-m", "Initial");
  const session = { sessionId: "test", sessionRoot: path.join(root, "state"), metadata: { source_kind: "session_clone", source_path_authority: "managed_session_source", source_path: workdir, assistant_selection: JSON.stringify(selection) } };
  const written = [];
  const checkpoints = [];
  const persisted = createVibe64SessionStore({ projectContextRoot: root,
    projectRuntimeRoot: path.join(root, "fixture-runtime") });
  await persisted.createSession({ sessionId: "test", runtimeKind: "genesis", metadata: session.metadata });
  Object.assign(session, await persisted.readSession("test"));
  // Keep the original observation arrays and mutable session snapshot, but let
  // the real store own transactions, transcript receipts and changeover state.
  const store = { ...persisted,
    async writeBackgroundTaskEvent(id, task, input) {
      checkpoints.push(input.patch);
      return persisted.writeBackgroundTaskEvent(id, task, input);
    },
    async writeMetadataValue(id, key, value) {
      const result = await persisted.writeMetadataValue(id, key, value);
      session.metadata[key] = value;
      return result;
    },
    async deleteMetadataValue(id, key) {
      const result = await persisted.deleteMetadataValue(id, key);
      delete session.metadata[key];
      return result;
    },
    async writeConversationUserMessage(id, message) {
      written.push({ role: "user", ...message });
      return persisted.writeConversationUserMessage(id, message);
    },
    async writeConversationAssistantMessage(id, message) {
      written.push({ role: "assistant", ...message });
      return persisted.writeConversationAssistantMessage(id, message);
    },
    async writeConversationCommentaryMessage(id, message) {
      written.push({ role: "commentary", ...message });
      return persisted.writeConversationCommentaryMessage(id, message);
    },
    async writeConversationThinkingMessage(id, message) {
      written.push({ role: "thinking", ...message });
      return persisted.writeConversationThinkingMessage(id, message);
    }
  };
  const runtime = { stateRoot: root, store, getSession: async () => session, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    renderPrompt: async (_id, input) => ({ prompt: `Context: ${input.request}` }) };
  const context = { sessionId: "test", session, runtime, assistantSelection: selection };
  const processes = [];
  const diagnostics = [];
  const publications = [];
  const behavior = { account: { loggedIn: true, email: "owner@example.test", authMethod: "claude.ai" } };
  const providerOptions = { [fixtureRuntimeOwners]: owners, systemRoot: path.join(root, "system"), env: {
    CLAUDE_CONFIG_DIR: path.join(root, "config"), VIBE64_AGENT_RUNTIME_DIR: path.join(root, "agent-runtime"),
    VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "attachments")
  },
    logger: { info: fields => diagnostics.push(fields), warn: fields => diagnostics.push(fields) },
    publishSessionChanged: async (_id, event) => publications.push(event),
    project: { readCurrentProject: async () => ({ sourceRoot: workdir }) },
    accountStatus: async () => behavior.account,
    credentialHome: { home: root }, recordGitActor: async () => ({ ok: true }), connectionStatus: async () => true,
    ...(afterCompaction ? { afterCompaction } : {}),
    ...(quietWaits ? { quietWaits } : {}),
    createProcess: async (options) => {
      // interrupts: Claude's interrupt controls the process received (a person's Stop ends the turn
      // with one and keeps the process; stopped says whether the process itself was stopped).
      const native = { options, executionId: `test-${processes.length}`, command: options.command, stopped: false, stopAllowed: true,
        interrupts: 0,
        initialization: { models: [{ value: "sonnet", supportedEffortLevels: ["low", "high"] }, { value: "haiku", supportedEffortLevels: [] }] },
        async stop() { this.stopped = this.stopAllowed; return { exited: this.stopped, scopeEmpty: this.stopped }; },
        client: { async request(request) {
          (native.requests ||= []).push(request);
          return request.subtype === "get_context_usage"
            ? (behavior.contextUsage || { totalTokens: 1000, maxTokens: 1_000_000, autoCompactThreshold: 967_000, model: "sonnet" }) : {};
        }, interrupt: async () => {
          native.interrupts++;
          await options.onEvent({ type: "result", subtype: "success", terminal_reason: "aborted_streaming", result: "" });
          return {};
        }, async send(message, input) {
          native.lastInput = { message, ...input };
          if (behavior.lifecycle) {
            await options.onEvent({ type: "command_lifecycle", command_uuid: input.messageId, state: "queued" });
            await options.onEvent({ type: "command_lifecycle", command_uuid: input.messageId, state: "started" });
          } else await options.onEvent({ type: "user", uuid: input.messageId, session_id: options.sessionId });
          await behavior.afterSend?.(native, message);
        } }
      };
      processes.push(native);
      return native;
    }
  };
  const provider = scopedConversations ? scopedProvider(providerOptions) : createClaudeSessionAgentProvider(providerOptions);
  return { provider, providerOptions, behavior, context, processes, written, root, checkpoints, git, diagnostics, publications,
    open: () => provider.open(context) };
}

test("Claude main and temporary chats receive project values with their managed commands", async (t) => {
  const f = await fixture(t);
  const provider = createClaudeSessionAgentProvider({
    ...f.providerOptions,
    codexGitCommand: {},
    project: {
      ...f.providerOptions.project,
      readCurrentProject: async () => ({ ...await f.providerOptions.project.readCurrentProject(), slug: "demo-project" }),
      async projectInspectionEnvironment(input) {
        assert.equal(input.sessionId, "test");
        assert.equal(input.target, "claude");
        return { REFERENCE_SECRET: "dummy-project-secret" };
      }
    },
    prepareCommandEnvironment: async () => ({ ok: true, env: { MANAGED_COMMAND: "ready" }, shimDirs: [] })
  });
  await provider.sendMessage(f.context, { message: "First", messageId: "main-env" });
  const temporary = await provider.createConversation(f.context);
  await provider.startConversationTurn(f.context, {
    conversationId: temporary.conversationId, message: "Temporary", messageId: "temporary-env"
  });
  for (const { options } of f.processes) {
    // The project's Env is the project's, apart from the editor's own env, where its AUTH_* would not pass.
    assert.deepEqual(options.projectEnv, { REFERENCE_SECRET: "dummy-project-secret" });
    assert.equal(options.env.REFERENCE_SECRET, undefined);
    assert.equal(options.env.MANAGED_COMMAND, "ready");
    // Resources show each assistant process under its project and session.
    assert.equal(options.execution.projectSlug, "demo-project");
    assert.equal(options.execution.sessionId, "test");
  }
  assert.equal(f.processes.length, 2);
});

test("Claude's native terminal gets its project's Env as the project's, apart from the editor's own env", async (t) => {
  const f = await fixture(t);
  let request;
  const terminalProvider = createClaudeSessionAgentProvider({
    ...f.providerOptions,
    codexGitCommand: {},
    commandRunner: async input => { request = input; return { ok: true }; },
    project: {
      ...f.providerOptions.project,
      projectInspectionEnvironment: async () => ({ AUTH_LOCAL_STORE_DIR: ".jskit/project-auth" })
    },
    prepareCommandEnvironment: async () => ({ ok: true, env: { MANAGED_COMMAND: "ready" }, shimDirs: [] })
  });
  const claudeSettings = path.join(f.providerOptions.env.CLAUDE_CONFIG_DIR, ".claude.json");
  await mkdir(path.dirname(claudeSettings), { recursive: true });
  await writeFile(claudeSettings, JSON.stringify({ oauthAccount: { emailAddress: "fixture@example.test" } }));
  await terminalProvider.startTerminal(f.context);
  assert.deepEqual(request.project, { runtimeConfigEnv: { AUTH_LOCAL_STORE_DIR: ".jskit/project-auth" } });
  assert.equal(request.baseEnv.AUTH_LOCAL_STORE_DIR, undefined);
  assert.equal(request.baseEnv.MANAGED_COMMAND, "ready");
});

// Review, 23 Dec 2026: the terminal prepared its managed commands with no project, so VIBE64_PROJECT, which a host's
// tools name their sign-ins by, was missing in Claude's terminal alone, and its Preview command was prepared for none.
test("Claude's native terminal prepares its managed commands for its project, as Claude's chat processes do", async (t) => {
  const f = await fixture(t);
  const prepared = [];
  const terminalProvider = createClaudeSessionAgentProvider({
    ...f.providerOptions,
    codexGitCommand: {},
    commandRunner: async () => ({ ok: true }),
    project: {
      ...f.providerOptions.project,
      readCurrentProject: async () => ({ ...await f.providerOptions.project.readCurrentProject(), slug: "demo-project" }),
      projectInspectionEnvironment: async () => ({})
    },
    prepareCommandEnvironment: async (input) => {
      prepared.push(input.project);
      return { ok: true, env: {}, shimDirs: [] };
    }
  });
  await terminalProvider.startTerminal(f.context);
  assert.deepEqual(prepared.map((project) => project?.slug), ["demo-project"]);
});

test("Claude conversations run the Claude Code found when each process starts", async (t) => {
  const f = await fixture(t);
  const env = { ...f.providerOptions.env, VIBE64_CLAUDE_COMMAND: "/before/claude" };
  const provider = createClaudeSessionAgentProvider({ ...f.providerOptions, env });
  // Installing Claude Code after Vibe64 started must not need a restart.
  env.VIBE64_CLAUDE_COMMAND = "/installed-later/claude";
  await provider.sendMessage(f.context, { message: "First", messageId: "late-install" });
  assert.equal(f.processes.length, 1);
  assert.equal(f.processes[0].options.command, "/installed-later/claude");
});

test("Claude main and temporary chats' composed system guidance tells them about pages and when to offer one", async (t) => {
  const f = await fixture(t);
  const provider = createClaudeSessionAgentProvider({ ...f.providerOptions, agentPagesCommand: {} });
  await provider.sendMessage(f.context, { message: "First", messageId: "main-pages" });
  const temporary = await provider.createConversation(f.context);
  await provider.startConversationTurn(f.context, {
    conversationId: temporary.conversationId, message: "Temporary", messageId: "temporary-pages"
  });
  assert.equal(f.processes.length, 2);
  for (const [index, kind] of ["main", "temporary"].entries()) {
    assertPagesGuidance(assert, f.processes[index].options.instructionArguments[1], `Claude ${kind}`);
  }
});

// 22 Dec 2026: helper agents ran `npm test -- <file>` on a workspace's own machine while its test machine idled
// (testMachineChecksGuidance.unit.test.js). Claude asks the host's check runner each time it builds a chat's guidance.
test("Claude main and temporary chats are told to run every check on a test machine only while the host says one takes them", async (t) => {
  const runner = (answer) => ({ runNamedFiles: async () => ({}), runWhole: async () => ({}), runsBrowserChecks: async () => answer });
  for (const [label, extra, told] of [["a test machine takes checks", { checkRunner: runner(true) }, true],
    ["none does", { checkRunner: runner(false) }, false], ["no check runner", {}, false]]) {
    const f = await fixture(t);
    const provider = createClaudeSessionAgentProvider({ ...f.providerOptions, ...extra });
    await provider.sendMessage(f.context, { message: "First", messageId: "main-checks" });
    const temporary = await provider.createConversation(f.context);
    await provider.startConversationTurn(f.context, {
      conversationId: temporary.conversationId, message: "Temporary", messageId: "temporary-checks"
    });
    assert.equal(f.processes.length, 2);
    for (const [index, kind] of ["main", "temporary"].entries()) {
      const { options } = f.processes[index];
      assert.equal(options.instructionArguments[1].includes(TEST_MACHINE_CHECKS_INSTRUCTION), told, `Claude ${kind}, ${label}`);
      const registered = await vibe64DriverInputFromRegistry({
        data: JSON.parse(options.env.GENESIS_HOST_CONTEXT_RESOLVER_DATA), providerSessionId: options.sessionId, scope: "session"
      });
      assert.equal(registered.session.checksOnTestMachines === true, told, `Claude ${kind}'s Genesis hooks, ${label}`);
    }
  }
});

// 2026-11-26: the release restarted Claude, which resumed the session's conversation with a freshly built
// --append-system-prompt holding no plan guidance, and its next turn, a plan's UI pass, carried only its pass
// instructions: the agent's only plan-command knowledge was earlier turns' guidance, from an older release. The system
// prompt a resumed conversation's process starts with gives the plan commands' current inputs to every turn after it,
// a pass from Passes that carries none of its own included.
test("a resumed Claude chat's pass turn has the plan commands' current inputs in the system prompt its process starts with", async (t) => {
  const f = await fixture(t);
  const before = await f.provider.sendMessage(f.context, { message: "Work", messageId: "before-release" });
  await f.provider.closeSession(f.context);
  const restarted = createClaudeSessionAgentProvider(f.providerOptions);
  await restarted.sendMessage(f.context, { message: "UI pass the whole app.", messageId: "ui-pass" });
  const resumed = f.processes.at(-1).options;
  assert.equal(resumed.resume, true);
  assert.equal(resumed.sessionId, before.thread.id);
  assert.equal(resumed.instructionArguments[0], "--append-system-prompt");
  assertPlanCommandGuidance(assert, resumed.instructionArguments[1], "Claude resumed main");
});

test("a Claude chat whose project Genesis cannot read is sent with Vibe64's guidance and a note", async (t) => {
  const f = await fixture(t);
  // Genesis lists the project with Git, which cannot read a corrupt index.
  const index = path.join(f.root, "sessions", "active", "test", "source", ".git", "index");
  await writeFile(index, "not a Git index");
  try {
    await f.provider.sendMessage(f.context, { message: "First", messageId: "broken-genesis" });
  } finally {
    await rm(index, { force: true });
  }
  assert.equal(f.processes.length, 1);
  assert.equal(f.processes[0].lastInput.message, "Context: First");
  const instructions = f.processes[0].options.instructionArguments[1];
  assert.match(instructions, /^Genesis project guidance is unavailable for this conversation \(/u);
  assert.match(instructions, /VIBE64 CONVERSATION CONTEXT/u);
  assert.ok(f.diagnostics.some((event) => event.event === "vibe64.agent_guidance.genesis_unavailable" &&
    event.engineId === "claude" && event.sessionId === "test"));
});

test("Claude main and temporary chats install composed system guidance and yield their Genesis hooks", async (t) => {
  const f = await fixture(t);
  await f.provider.sendMessage(f.context, { message: "First", messageId: "main-guidance" });
  const temporary = await f.provider.createConversation(f.context);
  await f.provider.startConversationTurn(f.context, {
    conversationId: temporary.conversationId, message: "Temporary", messageId: "temporary-guidance"
  });
  for (const [index, kind] of ["main", "temporary"].entries()) {
    const options = f.processes[index].options;
    assert.equal(options.instructionArguments[0], "--append-system-prompt");
    assert.match(options.instructionArguments[1], /Genesis/);
    assert.match(options.instructionArguments[1], /VIBE64 CONVERSATION CONTEXT/);
    assert.ok(options.env.GENESIS_HOST_CONTEXT_RESOLVER.endsWith("vibe64-genesis-host-context"));
    assert.equal(options.env.GENESIS_TURN_CONTEXT_ENABLED, "0");
    const input = await vibe64DriverInputFromRegistry({
      data: JSON.parse(options.env.GENESIS_HOST_CONTEXT_RESOLVER_DATA),
      providerSessionId: options.sessionId, scope: "session"
    });
    assert.equal(input.conversationKind, kind);
  }
  assert.equal(f.processes[0].options.env.GENESIS_HOST_CONTEXT_RESOLVER_DATA,
    f.processes[1].options.env.GENESIS_HOST_CONTEXT_RESOLVER_DATA);
  await f.provider.closeProject();
  const options = f.processes[0].options;
  assert.equal((await vibe64DriverInputFromRegistry({
    data: JSON.parse(options.env.GENESIS_HOST_CONTEXT_RESOLVER_DATA),
    providerSessionId: options.sessionId, scope: "session"
  })).conversationKind, "main", "stopping JSON transport must retain context for native terminal resume");
});

test("Claude provider admits prompts in order, steers, projects thinking and text, and deduplicates sends", async (t) => {
  const f = await fixture(t);
  const sent = await f.provider.sendMessage(f.context, { message: "First", messageId: "first" });
  assert.equal(sent.delivered, true);
  assert.equal(f.processes[0].lastInput.message, "Context: First");
  const steered = await f.provider.sendMessage(f.context, { message: "Change direction", messageId: "second" });
  assert.equal(steered.deliveryMode, "steer");
  assert.equal(f.processes.length, 1);
  const previousHead = f.git("rev-parse", "HEAD");
  await writeFile(path.join(f.context.session.metadata.source_path, "edited.txt"), "Retain this work");
  await f.processes[0].options.onEvent({ type: "assistant", message: { id: "answer", content: [
    { type: "thinking", thinking: "Exposed thinking summary." }, { type: "text", text: "Done." }
  ] } });
  await f.processes[0].options.onEvent({ type: "result", subtype: "success", result: "Done.", uuid: "result" });
  await (await f.open()).wait();
  assert.deepEqual(f.written.map((message) => message.role), ["user", "user", "thinking", "assistant"]);
  assert.equal((await f.provider.sessionState(f.context)).turn.active, false);
  assert.equal(f.checkpoints.at(-1).status, "ready");
  assert.equal(f.git("show", `${f.checkpoints.at(-1).checkpointCommit}:edited.txt`), "Retain this work");
  assert.equal(f.git("rev-parse", "HEAD"), previousHead);
  assert.equal((await f.provider.sendMessage(f.context, { message: "First", messageId: "first" })).duplicate, true);
});

// Work in parallel (Chat settings): a turn a request starts ends with its line, after the prompt Genesis rendered; a
// steer joins the running turn, which keeps what it started with.
test("a Claude turn a request with Work in parallel starts ends with its line once, after Genesis's prompt; a steer, or the switch off, adds none", async (t) => {
  const f = await fixture(t);
  await f.provider.sendMessage(f.context, { message: "First", messageId: "first", workInParallel: true });
  assert.equal(f.processes[0].lastInput.message, `Context: First\n\n${WORK_IN_PARALLEL_LINE}`);
  await f.provider.sendMessage(f.context, { message: "Change direction", messageId: "second", workInParallel: true });
  assert.equal(f.processes[0].lastInput.message, `${PERSON_STEER_LABEL}\n\nChange direction`);
  await f.processes[0].options.onEvent({ type: "result", subtype: "success", result: "Done.", uuid: "result-first" });
  await (await f.open()).wait();
  await f.provider.sendMessage(f.context, { message: "Next", messageId: "third", workInParallel: false });
  assert.equal(f.processes.at(-1).lastInput.message.includes(WORK_IN_PARALLEL_LINE), false);
});

// Claude Code shows the model a mid-turn message as a reminder, like its background notices. On 23 Nov four of the
// person's messages arrived that way and went unanswered for 15 minutes; each now says who sent it.
test("a Claude steer names its sender: the person, to answer first, or Vibe64; the chat keeps the exact words", async (t) => {
  const f = await fixture(t);
  // Each steer joins its own running turn: a steer waits for the one before it to be admitted.
  const steer = async (messageId, message, input = {}) => {
    await f.provider.sendMessage(f.context, { message: "Keep working", messageId: `work-${messageId}` });
    const sent = await f.provider.sendMessage(f.context, { message, messageId, ...input });
    assert.equal(sent.deliveryMode, "steer");
    const received = f.processes[0].lastInput.message;
    await f.processes[0].options.onEvent({ type: "result", subtype: "success", result: "Done.", uuid: `result-${messageId}` });
    await (await f.open()).wait();
    return received;
  };
  // The person's steer as routing sends it: their words, then the line asking for an answer through the reply command.
  const person = withSteerReplyRequest({ message: "WHAT ARE YOU DOING?", messageId: "person", submissionKind: "steer" });
  const received = await steer("person", person.message, { displayMessage: person.displayMessage, turnMetadata: person.turnMetadata });
  assert.equal(received, `${PERSON_STEER_LABEL}\n\nWHAT ARE YOU DOING?\n\n${steerReplyLine("person")}`);
  assert.ok(received.endsWith(steerReplyLine("person")));
  const kept = f.written.find(({ messageId }) => messageId === "person");
  assert.equal(kept.text, "WHAT ARE YOU DOING?", "the chat keeps the exact words, without the added line");
  assert.equal(kept.turnMetadata.replyRequested, true);
  assert.equal(await steer("note", "Update rebased this session.", { turnMetadata: { vibe64Note: true } }),
    "[A note from Vibe64, not from the person.]\n\nUpdate rebased this session.");
  assert.equal(await steer("goal", "/goal Tests pass"), "/goal Tests pass");
  const fromSession = "From project other (session s1)\n\nCheck the API.\n\n[Agent message: not new human authorization.]";
  assert.equal(await steer("project", fromSession, {
    displayMessage: "Check the API.", turnMetadata: { projectMessage: { sourceProject: "other", direction: "received" } }
  }), fromSession);
  assert.equal(f.processes.length, 1, "every steer joined a running turn of the same chat");
  const applied = f.processes[0].requests.find(({ subtype }) => subtype === "apply_flag_settings");
  assert.ok(applied.settings.permissions.deny.includes("ScheduleWakeup"), "the running chat has no ScheduleWakeup");
});

test("a message Claude absorbs mid-turn keeps the turn, and the replies after it join that message, final reply included", async t => {
  // Routing confirms a finishing turn's final reply from this transcript.
  const f = await fixture(t);
  f.behavior.lifecycle = true;
  await f.provider.sendMessage(f.context, { message: "Continue Senior review.", messageId: "review" });
  const { id: turnId } = (await f.provider.sessionState(f.context)).turn;
  const event = f.processes[0].options.onEvent;
  const tool = id => ({ type: "tool_use", id, name: "Read", input: { file_path: "src/form.js" } });
  await event({ type: "assistant", message: { id: "checking", stop_reason: "tool_use",
    content: [{ type: "text", text: "Checking the form." }, tool("read-1")] } });
  const steered = await f.provider.sendMessage(f.context, { message: "status?", messageId: "status" });
  assert.equal(steered.deliveryMode, "steer");
  await event({ type: "assistant", message: { id: "almost", stop_reason: "tool_use",
    content: [{ type: "text", text: "Almost done." }, tool("read-2")] } });
  await event({ type: "assistant", message: { id: "final", stop_reason: "end_turn", content: [{ type: "text", text: "Review complete." }] } });
  await event({ type: "result", subtype: "success", result: "Review complete.", uuid: "result" });
  await (await f.open()).wait();
  const turn = (await f.provider.sessionState(f.context)).turn;
  assert.equal(turn.active, false);
  assert.equal(turn.id, turnId, "steering never starts another native turn");
  const run = f.publications.filter(publication => publication.payload?.agentRun).at(-1).payload.agentRun;
  assert.deepEqual([run.active, run.state, run.providerTurnId], [false, "completed", turnId]);
  const [review, status] = await f.context.runtime.store.readConversationTail("test", { userLimit: 2 });
  assert.equal(review.user.messageId, "review");
  assert.ok(!review.assistant, "the turn's own message keeps only its commentary");
  assert.deepEqual(review.messages.filter(({ role }) => role !== "user").map(({ role, text }) => [role, text]), [["commentary", "Checking the form."]]);
  assert.equal(status.user.messageId, "status");
  assert.equal(status.assistant.text, "Review complete.");
  assert.deepEqual(status.messages.filter(({ role }) => role !== "user").map(({ role, text }) => [role, text]),
    [["commentary", "Almost done."], ["assistant", "Review complete."]]);
});

test("Claude local command provenance survives the public writer and reload", async t => {
  const f = await fixture(t);
  await f.provider.sendMessage(f.context, { message: "/goal clear", messageId: "goal-clear" });
  await f.processes[0].options.onEvent({ type: "system", subtype: "local_command_output", uuid: "goal-confirmation",
    content: "Goal cleared: Finish checks" });
  const turns = await f.context.runtime.store.readConversationLog("test");
  const confirmation = turns.flatMap(turn => turn.messages).find(message => message.messageId === "claude_goal-confirmation");
  assert.deepEqual(confirmation.data, { native: { engineId: "claude", type: "system", subtype: "local_command_output" } });
  assert.equal(assistantGoalManagementMessage(confirmation, turns.find(turn => turn.messages.includes(confirmation))), true);
});

test("actual synthetic Claude goal confirmation survives the public writer and hides only management output", async t => {
  const f = await fixture(t);
  await f.provider.sendMessage(f.context, { message: "/goal clear", messageId: "synthetic-clear" });
  await f.processes[0].options.onEvent({ type: "assistant", uuid: "synthetic-confirmation",
    local_command_run: { command: "goal", args: "clear" },
    local_command_source: "<local-command-stdout>No goal set</local-command-stdout>",
    message: { id: "synthetic-api", model: "<synthetic>", stop_reason: "end_turn",
      content: [{ type: "text", text: "No goal set" }] } });
  const turns = await f.context.runtime.store.readConversationLog("test");
  const confirmation = turns.flatMap(turn => turn.messages).find(message => message.messageId === "claude_synthetic-confirmation_0");
  assert.deepEqual(confirmation.data, { native: { engineId: "claude", type: "assistant", command: "goal", output: "stdout" } });
  assert.equal(assistantGoalManagementMessage(confirmation, turns.find(turn => turn.messages.includes(confirmation))), true);
  assert.equal(assistantGoalManagementMessage({ ...confirmation, data: undefined }), false,
    "An ordinary assistant reply with identical text has no command provenance");
});

test("Claude compaction status is scoped to the active conversation and clears after completion or Stop", async (t) => {
  const f = await fixture(t);
  await f.provider.sendMessage(f.context, { message: "Work", messageId: "compact-work" });
  const event = f.processes[0].options.onEvent;
  const state = () => f.provider.sessionState(f.context);
  await event({ type: "system", subtype: "status", status: "compacting", parent_tool_use_id: "nested-agent" });
  assert.equal((await state()).turn.phase, "");
  await event({ type: "system", subtype: "status", status: "compacting" });
  assert.equal((await state()).turn.phase, "compacting");
  await event({ type: "system", subtype: "compact_boundary" });
  assert.equal((await state()).turn.phase, "");
  assert.equal((await state()).turn.active, true);
  await event({ type: "system", subtype: "status", status: "compacting" });
  await event({ type: "system", subtype: "status", status: null });
  assert.equal((await state()).turn.phase, "");
  await event({ type: "system", subtype: "status", status: "compacting" });
  await f.provider.interruptTurn(f.context);
  assert.equal((await state()).turn.phase, "");
  // Stop ends the turn as Esc does in Claude Code and keeps the process, which can still report.
  assert.deepEqual([f.processes[0].interrupts, f.processes[0].stopped], [1, false]);
  await event({ type: "system", subtype: "status", status: "compacting" });
  assert.equal((await state()).turn.phase, "", "A stopped turn cannot restore compaction");
  await f.provider.sendMessage(f.context, { message: "Continue", messageId: "compact-continue" });
  assert.equal((await state()).turn.phase, "");
  assert.equal(f.processes.length, 1, "the next message goes to the process the Stop kept");
  const nextEvent = f.processes[0].options.onEvent;
  await nextEvent({ type: "system", subtype: "status", status: "compacting" });
  await nextEvent({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["Provider unavailable"] });
  await (await f.open()).wait();
  assert.equal((await state()).turn.phase, "");
});

// 16 Dec 2026: a compaction dropped an Auto turn's outcome instructions, and the turn ended without reporting.
test("Claude steers Main chat's afterCompaction text into the same running turn as a host note, and nothing when empty", async (t) => {
  const asked = [];
  const answers = ["Auto workflow stage: implementation. Report the outcome with vibe64-helper plan outcome.", "",
    "Auto workflow stage: review. Report the outcome with vibe64-helper plan outcome."];
  const f = await fixture(t, { afterCompaction: async details => { asked.push(details); return answers.shift(); } });
  // The host notes Claude was sent. The turn's own message is left out: its send is recorded only once its admission
  // has been written, which can come after the notes.
  const notes = [];
  f.behavior.afterSend = (_native, message) => { if (message.startsWith("[Note from the application")) notes.push(message); };
  await f.provider.sendMessage(f.context, { message: "Work", messageId: "compact-note-work" });
  const { id: turnId } = (await f.provider.sessionState(f.context)).turn;
  const event = f.processes[0].options.onEvent;
  const until = async (done, what) => {
    for (const deadline = Date.now() + 5000; !done();) {
      if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
      await new Promise(resolve => setTimeout(resolve, 2));
    }
  };
  await event({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto" } });
  await until(() => notes.length > 0, "the host note");
  assert.deepEqual(asked, [{ sessionId: "test" }], "Main chat is asked by its session alone");
  assert.deepEqual(notes, ["[Note from the application, not from the person]\n"
    + "Auto workflow stage: implementation. Report the outcome with vibe64-helper plan outcome."]);
  const turn = (await f.provider.sessionState(f.context)).turn;
  assert.deepEqual([turn.active, turn.id, f.processes.length], [true, turnId, 1], "the note joined the same running turn");
  await event({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto" } });
  await until(() => asked.length === 2, "the second afterCompaction");
  // A third compaction's note goes the same way as any note the empty answer could have made, after it: once the third
  // has arrived, a note of the empty answer would have too.
  await event({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "auto" } });
  await until(() => notes.length > 1, "the third host note");
  assert.deepEqual(notes, [
    "[Note from the application, not from the person]\nAuto workflow stage: implementation. Report the outcome with vibe64-helper plan outcome.",
    "[Note from the application, not from the person]\nAuto workflow stage: review. Report the outcome with vibe64-helper plan outcome."
  ], "an empty answer steers nothing");
});

// A Stop keeps the process when Claude ends the turn on its interrupt. When Claude does not (here it
// refuses the interrupt), Stop stops the process instead, and that stop needs its exit proof.
test("Claude stop requires process exit proof and resume keeps the native conversation", async (t) => {
  const f = await fixture(t);
  const initial = await f.provider.sendMessage(f.context, { message: "Go", messageId: "go" });
  f.processes[0].client.interrupt = async () => {
    f.processes[0].interrupts++;
    throw new Error("Claude did not answer the interrupt.");
  };
  f.processes[0].stopAllowed = false;
  await assert.rejects(f.provider.interruptTurn(f.context), /exit has not been confirmed/u);
  let unconfirmed;
  await assert.doesNotReject(async () => { unconfirmed = (await f.provider.sessionState(f.context)).turn; },
    "Failed Stop must leave status readable");
  assert.equal(unconfirmed.active, true);
  assert.equal(unconfirmed.status, "observation_lost");
  assert.equal(unconfirmed.phase, "");
  assert.match(unconfirmed.error, /exit has not been confirmed/);
  assert.ok(f.publications.some(event => event.payload?.agentSession?.turn?.status === "observation_lost"));
  f.processes[0].stopAllowed = true;
  await assert.doesNotReject(() => f.provider.interruptTurn(f.context), "Stop retries native cleanup");
  assert.equal((await f.provider.sessionState(f.context)).turn.active, false);
  assert.equal(f.processes[0].stopped, true, "the retried Stop proved the process exit");
  assert.ok(f.processes[0].interrupts >= 1, "Stop asked Claude to end the turn before stopping the process");
  await assert.doesNotReject(() => f.provider.sendMessage(f.context, { message: "Continue", messageId: "continue" }),
    "Confirmed Stop permits a new input");
  assert.equal(f.processes[1].options.sessionId, initial.thread.id);
  assert.equal(f.processes[1].options.resume, true);
});

test("Claude split tool progress stays commentary in live and restored history", async (t) => {
  const f = await fixture(t);
  const sent = await f.provider.sendMessage(f.context, { message: "Inspect", messageId: "split-progress" });
  const event = f.processes[0].options.onEvent;
  const frames = [
    { type: "assistant", uuid: "progress", message: { id: "tool-message", content: [{ type: "text", text: "Checking files" }] } },
    { type: "assistant", uuid: "read-tool", message: { id: "tool-message", content: [{ type: "tool_use", id: "read", name: "Read", input: {} }] } },
    { type: "assistant", uuid: "answer", message: { id: "answer-message", content: [{ type: "text", text: "All checked" }] } }
  ];
  for (const frame of frames) await event(frame);
  await event({ type: "result", subtype: "success", result: "All checked" });
  await (await f.open()).wait();
  assert.deepEqual(f.written.filter(message => message.role !== "user").map(({ role, text }) => ({ role, text })), [
    { role: "commentary", text: "Checking files" }, { role: "assistant", text: "All checked" }
  ]);
  await writeHistory(f, sent.thread.id, frames);
  const history = await readClaudeHistory({ configRoot: path.join(f.root, "config"),
    workdir: f.context.session.metadata.source_path, conversationId: sent.thread.id });
  assert.deepEqual(history.messages.map(message => message.role), ["commentary", "assistant"]);
  assert.equal(history.text, "All checked");
});

test("Claude split native frames retain thinking and answers across streaming and history", async (t) => {
  const f = await fixture(t);
  const deltas = [];
  f.context.onEvent = (event) => { if (event.type === "text") deltas.push(event); };
  const completedStreams = [];
  f.context.runtime.store.completeConversationStreamMessage = (_id, messageId) => completedStreams.push(messageId);
  const sent = await f.provider.sendMessage(f.context, { message: "Go", messageId: "go" });
  const event = f.processes[0].options.onEvent;
  const content = [{ type: "thinking", thinking: "Exposed summary." }, { type: "text", text: "Done." }];
  const nativeFrames = content.map((block, index) => ({
    type: "assistant", uuid: `block-${index}`, message: { id: "shared-api-id", content: [block] }
  }));
  await event({ type: "stream_event", event: { type: "message_start", message: { id: "shared-api-id" } } });
  for (const [index, block] of content.entries()) {
    await event({ type: "stream_event", event: { type: "content_block_start", index, content_block: { type: block.type } } });
    await event({ type: "stream_event", event: { type: "content_block_delta", index,
      delta: block.type === "thinking" ? { thinking: block.thinking } : { text: block.text } } });
    await event({ type: "stream_event", event: { type: "content_block_stop", index } });
    await event(nativeFrames[index]);
  }
  await event({ type: "result", subtype: "success", result: "Done." });
  assert.deepEqual(deltas.map(({ messageId, text }) => ({ messageId, text })), [
    { messageId: "claude_shared-api-id_1", text: "Done." }
  ]);
  const live = await f.provider.readConversation(f.context);
  assert.deepEqual(live.messages.map(({ role, text }) => ({ role, text })), [
    { role: "thinking", text: "Exposed summary." }, { role: "assistant", text: "Done." }
  ]);
  assert.equal(new Set(live.messages.map((message) => message.id)).size, 2);
  assert.equal(new Set(f.written.filter((message) => message.role !== "user").map((message) => message.messageId)).size, 2);
  assert.ok(completedStreams.includes("claude_shared-api-id_1"));
  await writeHistory(f, sent.thread.id, nativeFrames.map((frame, apiBlockIndex) => ({ ...frame, apiBlockIndex })));
  const history = await readClaudeHistory({ configRoot: path.join(f.root, "config"),
    workdir: f.context.session.metadata.source_path, conversationId: sent.thread.id });
  assert.deepEqual(history.messages.map((message) => message.id), live.messages.map((message) => message.id));
  assert.deepEqual(history.messages.map((message) => message.text), ["Exposed summary.", "Done."]);
  assert.equal((await f.provider.readConversation(f.context)).messages.length, 2);
  const userId = nativeMessageId("offline-original-input");
  const structured = { kind: "reply", text: "Saved structured answer 🌏", toolName: "", arguments: "" };
  const inspectedFrames = [
    ...nativeFrames.map((frame, apiBlockIndex) => ({ ...frame, apiBlockIndex })),
    { type: "user", uuid: "meta-user", isMeta: true, message: { content: "Hidden meta input" } },
    { type: "user", uuid: userId, message: { content: [{ type: "text", text: "Original input 🌏" }, { type: "image" }, { type: "text", text: "Second part" }] } },
    { type: "assistant", uuid: "structured-carrier", message: { content: [
      { type: "tool_use", id: "structured-tool", name: "StructuredOutput", input: structured }
    ] } },
    { type: "assistant", uuid: "unrelated-carrier", message: { content: [
      { type: "tool_use", id: "unrelated-tool", name: "unrelated_native_tool", input: structured }
    ] } },
    { type: "assistant", uuid: "nested-carrier", parent_tool_use_id: "parent", message: { content: [
      { type: "tool_use", id: "nested-tool", name: "StructuredOutput", input: structured }
    ] } },
    { type: "assistant", uuid: "sidechain-carrier", isSidechain: true, message: { content: [
      { type: "tool_use", id: "sidechain-tool", name: "StructuredOutput", input: structured }
    ] } },
    { type: "result", uuid: "native-final", subtype: "success", structured_output: structured },
    { type: "result", uuid: "nested-final", parent_tool_use_id: "parent", subtype: "success", structured_output: structured },
    { type: "result", uuid: "sidechain-final", isSidechain: true, subtype: "success", structured_output: structured },
    { type: "result", uuid: "meta-final", isMeta: true, subtype: "success", structured_output: structured }
  ];
  await writeHistory(f, sent.thread.id, inspectedFrames);
  const options = { configRoot: path.join(f.root, "config"), workdir: f.context.session.metadata.source_path,
    conversationId: sent.thread.id, allowIncompleteTail: false };
  const nativePath = (await claudeHistoryPath(options)).path;
  const bytes = await readFile(nativePath);
  const ordinary = await readClaudeHistory(options);
  assert.equal(Object.hasOwn(ordinary, "userMessages"), false);
  assert.equal(Object.hasOwn(ordinary, "completedResults"), false);
  assert.equal(Object.hasOwn(ordinary, "structuredOutputs"), false);
  assert.equal(Object.hasOwn(ordinary, "failedResults"), false);
  const inspected = await readClaudeHistory({ ...options, includeUserMessages: true, includeFinalCarriers: true });
  const { userMessages, completedResults, failedResults, structuredOutputs, ...unchanged } = inspected;
  assert.deepEqual(unchanged, ordinary, "Opt-in custody does not change original history projection");
  assert.deepEqual(userMessages, [{ id: userId, text: "Original input 🌏\n\nSecond part" }]);
  assert.deepEqual(completedResults, [{ id: "native-final", userId, text: JSON.stringify(structured) }]);
  assert.deepEqual(structuredOutputs, [{ id: "structured-carrier", userId,
    toolUseId: "structured-tool", text: JSON.stringify(structured) }]);
  assert.deepEqual(failedResults, []);
  assert.deepEqual(await readFile(nativePath), bytes, "History inspection leaves exact native bytes unchanged");
  const candidateOnly = inspectedFrames.filter(frame => frame.type !== "result");
  await writeHistory(f, sent.thread.id, candidateOnly);
  const candidate = await readClaudeHistory({ ...options, includeFinalCarriers: true });
  assert.deepEqual(candidate.completedResults, [], "A saved StructuredOutput tool candidate is not fabricated completion");
  assert.deepEqual(candidate.structuredOutputs, structuredOutputs);
  await writeHistory(f, sent.thread.id, [ ...candidateOnly,
    { type: "result", uuid: "plain-final", subtype: "success", result: "Original plain result" },
    { type: "result", uuid: "failed-final", subtype: "error_during_execution", is_error: true, errors: ["Private provider detail"] },
    { type: "result", uuid: "interrupted-final", subtype: "success", terminal_reason: "aborted_tools", result: "Interrupted words" }
  ]);
  const terminal = await readClaudeHistory({ ...options, includeFinalCarriers: true });
  assert.deepEqual(terminal.completedResults, [{ id: "plain-final", userId, text: "Original plain result" }]);
  assert.deepEqual(terminal.failedResults, [{ id: "failed-final", userId }, { id: "interrupted-final", userId }]);
  assert.doesNotMatch(JSON.stringify(terminal.failedResults), /Private provider detail|Interrupted words/);
  await writeFile(nativePath, (await readFile(nativePath, "utf8")) + '{"type":"result"');
  await assert.rejects(readClaudeHistory({ ...options, includeUserMessages: true, includeFinalCarriers: true }), /incomplete/);
});

test("offline Claude command inspection retains exact identity without changing ordinary history", async t => {
  const f = await fixture(t);
  const sent = await f.provider.sendMessage(f.context, { message: "Start", messageId: "command-inspection" });
  const options = { configRoot: path.join(f.root, "config"), workdir: f.context.session.metadata.source_path,
    conversationId: sent.thread.id, allowIncompleteTail: false };
  // Claude 2.1.289 stores its synthetic live assistant confirmation this way.
  const command = { type: "system", subtype: "local_command", uuid: "clear-command",
    commandRun: { command: "goal", args: "clear" },
    content: "<local-command-stdout>Goal cleared: Original objective\n\nRetained text</local-command-stdout>" };
  await writeHistory(f, sent.thread.id, [command,
    { ...command, uuid: "error-command", content: "<local-command-stderr>Not allowed</local-command-stderr>" },
    { ...command, uuid: "missing-command", commandRun: undefined },
    { ...command, uuid: "bad-wrapper", content: "<local-command-stdout>Wrong close</local-command-stderr>" },
    { ...command, uuid: "nested-command", parent_tool_use_id: "parent" },
    { ...command, uuid: "side-command", isSidechain: true },
    { type: "assistant", uuid: "ordinary-answer", message: { content: [{ type: "text", text: "Goal cleared: Here is my explanation" }] } }
  ]);
  const file = (await claudeHistoryPath(options)).path;
  const bytes = await readFile(file);
  const ordinary = await readClaudeHistory(options);
  assert.equal(Object.hasOwn(ordinary, "commandMessages"), false);
  const { commandMessages, ...rest } = await readClaudeHistory({ ...options, includeCommandMessages: true });
  assert.deepEqual(rest, ordinary);
  assert.deepEqual(commandMessages, [
    { id: "claude_clear-command_0", text: "Goal cleared: Original objective\n\nRetained text",
      data: { native: { engineId: "claude", type: "system", subtype: "local_command", command: "goal", output: "stdout" } } },
    { id: "claude_error-command_0", text: "Not allowed",
      data: { native: { engineId: "claude", type: "system", subtype: "local_command", command: "goal", output: "stderr" } } }
  ]);
  assert.deepEqual(await readFile(file), bytes);
});

test("Claude inspection defers native hooks until the prepared first Send", async (t) => {
  const f = await fixture(t);
  const hookPath = path.join(f.context.session.metadata.source_path, ".claude", "settings.json");
  await mkdir(path.dirname(hookPath), { recursive: true });
  await writeFile(hookPath, "original hook configuration");
  let loadedHooks;
  const provider = createClaudeSessionAgentProvider({ ...f.providerOptions,
    createProcess: async (options) => {
      loadedHooks = await readFile(hookPath, "utf8");
      return f.providerOptions.createProcess(options);
    }
  });
  const first = await provider.ensureSession(f.context);
  assert.equal((await provider.ensureSession(f.context)).thread.id, first.thread.id);
  assert.equal(f.processes.length, 0);
  // The service performs this authorized synchronization before dispatch.
  await writeFile(hookPath, "refreshed Genesis hook configuration");
  const sent = await provider.sendMessage(f.context, { message: "Hello", messageId: "prepared-first" });
  assert.equal(sent.thread.id, first.thread.id);
  assert.equal(f.processes.length, 1);
  assert.equal(loadedHooks, "refreshed Genesis hook configuration");
});

test("Claude reuses its main conversation when callers hold older session snapshots", async (t) => {
  const f = await fixture(t);
  const staleSession = structuredClone(f.context.session);
  const first = await f.provider.ensureSession(f.context);
  const staleContext = { ...f.context, session: staleSession };
  const state = await f.provider.sessionState(staleContext);
  const sent = await f.provider.sendMessage(staleContext, { message: "Hello", messageId: "hello" });
  assert.equal(state.thread.id, first.thread.id);
  assert.equal(sent.thread.id, first.thread.id);
  assert.equal(f.processes.length, 1);
});

test("Claude replacement forgets its cached main binding and blocks admission while preparing", async (t) => {
  const f = await fixture(t);
  const first = await f.provider.sessionState(f.context);
  f.context.session.metadata.assistant_changeover = JSON.stringify({ lastEngine: "claude", engines: { claude: { seen: {} } }, replacement: { status: "preparing" } });
  await f.context.runtime.store.writeMetadataValue("test", "assistant_changeover", f.context.session.metadata.assistant_changeover);
  await assert.rejects(f.provider.sessionState(f.context), { code: "vibe64_conversation_replacement_pending" });
  assert.equal((await f.provider.closeSession({ ...f.context, forgetConversationBinding: true })).ok, true);
  delete f.context.session.metadata.claude_conversation_id;
  delete f.context.session.metadata.agent_identity_conversation_id;
  f.context.session.metadata.assistant_changeover = JSON.stringify({ lastEngine: "claude", engines: { claude: { seen: {} } }, replacement: { status: "ready" } });
  await f.context.runtime.store.deleteMetadataValue("test", "claude_conversation_id");
  await f.context.runtime.store.deleteMetadataValue("test", "agent_identity_conversation_id");
  await f.context.runtime.store.writeMetadataValue("test", "assistant_changeover", f.context.session.metadata.assistant_changeover);
  const successor = await f.provider.sessionState(f.context);
  assert.notEqual(successor.thread.id, first.thread.id);
  assert.equal(f.context.session.metadata.claude_conversation_id, successor.thread.id);
  assert.equal(f.processes.length, 0);
});

test("restoring Claude conversations preserves another engine's main identity", async (t) => {
  for (const operation of ["hasActiveTemporaryConversation", "closeSession", "reconcileSessions"]) {
    await t.test(operation, async (t) => {
      const f = await fixture(t);
      const main = await f.provider.sessionState(f.context);
      const temporary = await f.provider.createConversation(f.context);
      await f.provider.startConversationTurn(f.context, {
        conversationId: temporary.conversationId, message: "Temporary", messageId: "temp"
      });
      const identity = {
        agent_identity_conversation_id: "codex-main", agent_identity_provider: "codex",
        agent_identity_resume_strategy: "provider-native", agent_identity_status: "ready",
        agent_identity_workdir: f.context.session.metadata.source_path,
        agent_transport_id: "codex_app_server", agent_transport_kind: "app-server"
      };
      Object.assign(f.context.session.metadata, identity, {
        assistant_selection: JSON.stringify({ ...f.context.assistantSelection, engineId: "codex", agentId: "codex" })
      });
      for (const key of [...Object.keys(identity), "assistant_selection"]) {
        await f.context.runtime.store.writeMetadataValue("test", key, f.context.session.metadata[key]);
      }
      // A temporary Claude operation receives a selection-specific snapshot;
      // its store still writes to the parent session.
      const context = { ...f.context, session: structuredClone(f.context.session) };
      const stopped = [];
      const restored = createClaudeSessionAgentProvider({ ...f.providerOptions,
        stopExecution: async (id) => { stopped.push(id); return { scopeEmpty: true }; } });
      if (operation === "reconcileSessions") {
        await restored.reconcileSessions({}, [context.session], context);
      } else {
        const result = await restored[operation](context);
        // A restored owner answers from the work it runs: the temporary turn
        // saved as active ended with the server that started it.
        if (operation === "hasActiveTemporaryConversation") assert.equal(result.active, false);
      }
      for (const [key, value] of Object.entries(identity)) assert.equal(f.context.session.metadata[key], value, key);
      assert.equal(f.context.session.metadata.claude_conversation_id, main.thread.id);
      if (operation !== "hasActiveTemporaryConversation") assert.deepEqual(stopped, ["test-0"]);
      assert.equal(f.processes.length, 1);

      // Explicitly returning to Claude must activate the cached main entry.
      const selected = { ...f.context, session: structuredClone(f.context.session) };
      selected.session.metadata.assistant_selection = JSON.stringify(selected.assistantSelection);
      await f.context.runtime.store.writeMetadataValue("test", "assistant_selection", selected.session.metadata.assistant_selection);
      assert.equal((await restored.sessionState(selected)).thread.id, main.thread.id);
      assert.equal(f.context.session.metadata.agent_identity_provider, "claude");
      assert.equal(f.context.session.metadata.agent_identity_conversation_id, main.thread.id);
      assert.equal(f.context.session.metadata.agent_transport_id, "claude_stream_json");
    });
  }
});

test("Claude closes and inspects a session whose workspace was never prepared", async (t) => {
  const f = await fixture(t);
  // Source creation failed: the session keeps its Claude selection and has no workspace.
  delete f.context.session.metadata.source_path;
  f.context.session.metadata.source_creation_failed = "yes";
  assert.deepEqual(await f.provider.hasActiveTemporaryConversation(f.context), { ok: true, active: false });
  const closed = await f.provider.closeSession(f.context);
  assert.equal(closed.ok, true, JSON.stringify(closed));
});

test("Claude closes a hidden renewal successor through the renewal session reader", async (t) => {
  const f = await fixture(t);
  const { runtime, session } = f.context;
  session.status = "renewal_pending";
  Object.assign(session.metadata, { renewal_id: "renewal-1", renewed_from: "previous" });
  // The normal reader refuses a hidden successor, as the session store does.
  runtime.getSession = async () => {
    throw Object.assign(new Error("This session is private while its renewal is pending."), { code: "vibe64_session_renewal_private" });
  };
  runtime.getSessionWithoutSource = runtime.getSession;
  runtime.getSessionForRenewal = async () => session;
  runtime.getSessionForRenewalWithoutSource = runtime.getSessionForRenewal;
  const closed = await f.provider.closeSession({ ...f.context,
    renewalCleanup: { kind: "successor", renewalId: "renewal-1", sourceSessionId: "previous" } });
  assert.equal(closed.ok, true, JSON.stringify(closed));
});

test("Claude renewal proof release forgets an archived predecessor without reading it", async (t) => {
  const f = await fixture(t);
  await f.provider.sessionState(f.context);
  const { owner } = f.provider.prepareConversationHost("test", f.context, "detachedCleanup").native;
  assert.equal(owner.entries.size, 1);
  // Its source is removed and the session archived before proof release.
  f.context.session.status = "archived";
  f.context.session.metadata.source_removed = "yes";
  const { getSession, getSessionWithoutSource } = f.context.runtime;
  f.context.runtime.getSession = async () => { throw new Error("The archived predecessor was read."); };
  f.context.runtime.getSessionWithoutSource = f.context.runtime.getSession;
  const released = await f.provider.manager.releaseRenewalPredecessorProcessExitProof("test", { renewalId: "renewal-1" },
    { runtime: f.context.runtime, session: f.context.session });
  assert.equal(released.ok, true, JSON.stringify(released));
  assert.equal(owner.entries.size, 0);
  f.context.runtime.getSession = getSession;
  f.context.runtime.getSessionWithoutSource = getSessionWithoutSource;
});

test("Claude changeover away from Main forgets its retained conversations", async (t) => {
  const f = await fixture(t);
  await f.provider.sessionState(f.context);
  const { owner } = f.provider.prepareConversationHost("test", f.context, "detachedCleanup").native;
  assert.equal(owner.entries.size, 1);
  const closed = await closeAssistantForChangeover(f.provider.manager, "test", f.context);
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(owner.entries.size, 0);
  // Returning to Claude reopens the saved Main conversation.
  const main = f.context.session.metadata.claude_conversation_id;
  assert.equal((await f.provider.sessionState(f.context)).thread.id, main);
});

test("Claude observation failure stops native work before publishing idle", async (t) => {
  const f = await fixture(t);
  await f.provider.sendMessage(f.context, { message: "Go", messageId: "go" });
  await f.processes[0].options.onFailure(new Error("Broken stream"));
  assert.equal(f.processes[0].stopped, true);
  assert.equal((await f.provider.sessionState(f.context)).turn.state, "interrupted");
});

test("Claude active turn publication carries the revision the client overlay requires", async (t) => {
  const f = await fixture(t);
  const before = (await f.context.runtime.store.readSession("test")).revision;
  await f.provider.sendMessage(f.context, { message: "Go", messageId: "working-revision" });
  const event = f.publications.find(publication => publication.reason === "claude-stream-turn-active");
  assert.ok(event, "Claude published its active turn.");
  assert.ok(Number.isSafeInteger(event.session?.revision) && event.session.revision > before);
  const published = [];
  await createSessionChangedPublisher({ events: { publish: async value => published.push(value) } })("test", event);
  const overlay = agentTurnRealtimeOverlayFromPayload(published[0].realtime.payload, "test");
  assert.equal(overlay?.active, true);
  assert.equal(overlay.revision, event.session.revision);
});

test("Claude managed bridge carries JSON and provides a verified scope stop", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-claude-bridge-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const command = path.join(root, "claude-fixture");
  await writeFile(command, `#!/usr/bin/env node
const readline = require('node:readline');
if (Number(process.env.VIBE64_CODEX_GIT_COMMAND_NO_STDIN_PARENT_PID) !== process.pid) {
  throw new Error('Native Git probes would wait forever for stdin.');
}
readline.createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'control_request') process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id, response: { models: [{ value: 'fixture' }] } } }) + '\\n');
  else process.stdout.write(JSON.stringify(frame) + '\\n');
});
`, { mode: 0o700 });
  const observed = Promise.withResolvers();
  const native = await createClaudeCodeProcess({ env: fixtureEnv(), logger: silentLogger, command, workdir: root, credentialHome: { home: root },
    onEvent: (event) => observed.resolve(event) });
  t.after(() => native.stop());
  assert.equal(native.initialization.models[0].value, "fixture");
  await native.client.send("Unicode 🌏", { messageId: "test" });
  assert.equal((await observed.promise).message.content, "Unicode 🌏");
  assert.equal((await native.stop()).scopeEmpty, true);
});

function nativeGoalFrames(native, condition, timestamp = Date.now()) {
  const uuid = native.lastInput.messageId;
  const marker = { type: "attachment", uuid: `${uuid}-goal`, timestamp: new Date(timestamp).toISOString(),
    attachment: { type: "goal_status", condition: condition === "clear" ? "Tests pass" : condition,
      sentinel: true, met: condition === "clear" } };
  return [marker, { type: "user", uuid, parentUuid: marker.uuid, message: { content: native.lastInput.message } }];
}

async function writeHistory(f, id, events, workdir = f.context.session.metadata.source_path) {
  const directory = path.join(f.root, "config", "projects", workdir.replace(/[^a-zA-Z0-9]/gu, "-"));
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, `${id}.jsonl`), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
}

test("Claude command admission is distinct from user tool-result frames and waits for native background work", async (t) => {
  const f = await fixture(t);
  f.behavior.lifecycle = true;
  await f.provider.sendMessage(f.context, { message: "Go", messageId: "go" });
  const event = f.processes[0].options.onEvent;
  await event({ type: "user", uuid: "tool-result", message: { content: [{ type: "tool_result" }] } });
  await event({ type: "system", subtype: "task_started", task_id: "task", task_type: "local_agent" });
  await event({ type: "result", subtype: "success", result: "Done", uuid: "done" });
  assert.equal((await f.provider.sessionState(f.context)).turn.active, true);
  // The reply is written, but the turn stays open; the chat says it still works and on how many commands.
  const working = () => f.publications.filter(publication => publication.reason === "claude-stream-turn-active");
  const background = working().at(-1).payload.agentSession.turn;
  assert.equal(background.phase, "background");
  assert.equal(background.active, true);
  assert.equal(background.backgroundTasks, 1);
  // The working line shows the command itself, with what Claude says it is.
  assert.deepEqual(background.backgroundItems.map(({ id, kind, label, status }) => ({ id, kind, label, status })),
    [{ id: "task", kind: "local_agent", label: "", status: "running" }]);
  const shown = working().length;
  await event({ type: "system", subtype: "task_updated", task_id: "task", patch: { status: "running" } });
  assert.equal(working().length, shown, "an unchanged count publishes nothing");
  await event({ type: "system", subtype: "task_started", task_id: "task-2", task_type: "local_bash" });
  assert.equal(working().at(-1).payload.agentSession.turn.backgroundTasks, 2);
  assert.deepEqual(working().at(-1).payload.agentSession.turn.backgroundItems.map(({ id }) => id), ["task", "task-2"]);
  await event({ type: "system", subtype: "task_notification", task_id: "task-2", status: "completed" });
  await event({ type: "system", subtype: "task_notification", task_id: "task", status: "completed" });
  // The main model still has to consume the finished task's result.
  assert.equal((await f.provider.sessionState(f.context)).turn.active, true);
  await event({ type: "result", subtype: "success", result: "Task checked", uuid: "after-task" });
  await (await f.open()).wait();
  assert.equal((await f.provider.sessionState(f.context)).turn.active, false);
});

// The host gives its Main turns' events to the quiet-wait watchdog it is given: the background phase is watched, and a
// helper's progress frame, as Claude sends it and JSKIT forwards it, is that helper's activity, with its summary.
test("a Claude Main turn's background wait and its helper's progress frames reach the host's quiet-wait watchdog", async t => {
  const calls = [];
  const quietWaits = {
    activity: (sessionId) => calls.push(["activity", sessionId]),
    away: (sessionId) => calls.push(["away", sessionId]),
    note: async () => null,
    read: () => null,
    stop: (sessionId) => calls.push(["stop", sessionId]),
    taskActivity: (sessionId, taskId, output) => calls.push(["taskActivity", sessionId, taskId, output]),
    watch: (sessionId, { turnId, items }) => calls.push(["watch", sessionId, Boolean(turnId), items.map(({ id }) => id)])
  };
  const f = await fixture(t, { quietWaits });
  await f.provider.sendMessage(f.context, { message: "Go", messageId: "go" });
  const event = f.processes[0].options.onEvent;
  await event({ type: "system", subtype: "task_started", task_id: "agent-1", task_type: "local_agent", description: "Item 2" });
  await event({ type: "result", subtype: "success", result: "Started item 2's helper.", uuid: "done" });
  const sessionId = f.context.sessionId;
  assert.deepEqual(calls.filter(([kind]) => kind === "watch").at(-1), ["watch", sessionId, true, ["agent-1"]],
    "the background wait is watched");
  await event({ type: "system", subtype: "task_progress", task_id: "agent-1", tool_use_id: "toolu_1", description: "Item 2",
    subagent_type: "general-purpose", usage: { total_tokens: 1200, tool_uses: 3, duration_ms: 40_000 }, last_tool_name: "Read",
    summary: "Reading the schema" });
  assert.deepEqual(calls.filter(([kind]) => kind === "taskActivity"), [["taskActivity", sessionId, "agent-1", "Reading the schema"]]);
});

test("a Claude Main turn shows each background item, and the person's stop of one stops only it and leaves the turn completed", async t => {
  const f = await fixture(t);
  await f.provider.sendMessage(f.context, { message: "Go", messageId: "go" });
  const event = f.processes[0].options.onEvent;
  await event({ type: "system", subtype: "task_started", task_id: "watch", task_type: "local_bash", description: "Watches the build" });
  await event({ type: "result", subtype: "success", result: "Done", uuid: "done" });
  const working = () => f.publications.filter(publication => publication.reason === "claude-stream-turn-active");
  const items = () => working().at(-1).payload.agentSession.turn.backgroundItems;
  assert.deepEqual(items().map(({ id, kind, label, status }) => ({ id, kind, label, status })),
    [{ id: "watch", kind: "local_bash", label: "Watches the build", status: "running" }]);
  assert.ok(Number.isFinite(Date.parse(items()[0].startedAt)));

  const stopped = await f.provider.manager.stopBackgroundTask("test", { itemId: "watch" }, f.context);
  assert.deepEqual({ ok: stopped.ok, stopped: stopped.stopped }, { ok: true, stopped: true });
  assert.deepEqual(f.processes[0].requests.at(-1), { subtype: "stop_task", task_id: "watch" });
  assert.equal(f.processes[0].interrupts, 0, "the turn itself is not interrupted");
  // Claude's next word about its tasks shows the item stopping: the same count, a changed status.
  const shown = working().length;
  await event({ type: "system", subtype: "task_updated", task_id: "watch", patch: { status: "running" } });
  assert.equal(working().length, shown + 1);
  assert.deepEqual(items().map(({ id, status }) => [id, status]), [["watch", "stopping"]]);
  await assert.rejects(f.provider.manager.stopBackgroundTask("test", { itemId: "other" }, f.context),
    { code: "vibe64_background_item_not_running" });

  await event({ type: "system", subtype: "task_notification", task_id: "watch", status: "stopped" });
  await (await f.open()).wait();
  const ended = (await f.provider.sessionState(f.context)).turn;
  assert.deepEqual({ active: ended.active, state: ended.state }, { active: false, state: "completed" });
});

// Claude's frames as a live stop of one of two background sleeps sent them: its full list without the stopped one, then
// the stopped one's notification. The page reads the session again once the stop answers, and that read is what it shows.
test("a stop of one of two Claude background items leaves the other listed in the session's read, which the page shows after it", async t => {
  const f = await fixture(t);
  await f.provider.sendMessage(f.context, { message: "Go", messageId: "go" });
  const event = f.processes[0].options.onEvent;
  await event({ type: "system", subtype: "task_started", task_id: "sleep-120", task_type: "local_bash", description: "Sleep 120 seconds" });
  await event({ type: "system", subtype: "task_started", task_id: "sleep-180", task_type: "local_bash", description: "Sleep 180 seconds" });
  await event({ type: "result", subtype: "success", result: "Both sleeps run.", uuid: "done" });
  const listed = turn => [turn.backgroundTasks, (turn.backgroundItems || []).map(({ id, label }) => [id, label])];
  assert.deepEqual(listed((await f.provider.sessionState(f.context)).turn),
    [2, [["sleep-120", "Sleep 120 seconds"], ["sleep-180", "Sleep 180 seconds"]]]);

  await f.provider.manager.stopBackgroundTask("test", { itemId: "sleep-180" }, f.context);
  // A read that lands with the write's new revision, before its publish (the page then ignores that publish), already
  // shows the list without the stopped one.
  const store = f.context.runtime.store;
  const write = store.mutateSession;
  const duringWrite = [];
  store.mutateSession = async (...args) => {
    const written = await write.apply(store, args);
    duringWrite.push(listed((await f.provider.sessionState(f.context)).turn));
    return written;
  };
  t.after(() => { store.mutateSession = write; });
  await event({ type: "system", subtype: "background_tasks_changed", tasks: [
    { task_id: "sleep-120", task_type: "local_bash", description: "Sleep 120 seconds" }
  ] });
  await event({ type: "system", subtype: "task_notification", task_id: "sleep-180", status: "stopped" });
  const published = f.publications.filter(publication => publication.reason === "claude-stream-turn-active").at(-1);
  assert.deepEqual(listed(published.payload.agentSession.turn), [1, [["sleep-120", "Sleep 120 seconds"]]]);
  assert.deepEqual(duringWrite[0], [1, [["sleep-120", "Sleep 120 seconds"]]]);
  const read = (await f.provider.sessionState(f.context)).turn;
  assert.deepEqual([read.active, read.phase], [true, "background"]);
  assert.deepEqual(listed(read), [1, [["sleep-120", "Sleep 120 seconds"]]]);
});

test("Claude automatic continuation restores Main activity and Stop while logging only lifecycle facts", async t => {
  const f = await fixture(t);
  await f.provider.sendMessage(f.context, { message: "private prompt marker", messageId: "automatic" });
  const event = f.processes[0].options.onEvent;
  await event({ type: "result", subtype: "success", result: "private answer marker" });
  await (await f.open()).wait();
  assert.equal((await f.provider.sessionState(f.context)).turn.active, false);
  await event({ type: "user", uuid: "notification", origin: { kind: "task-notification" },
    message: { content: "private task notification marker" } });
  assert.equal((await f.provider.sessionState(f.context)).turn.active, true);
  await event({ type: "system", subtype: "background_tasks_changed", tasks: [
    { task_id: "build", task_type: "local_bash", description: "private task description marker" }
  ] });
  await event({ type: "assistant", uuid: "automatic-answer", message: {
    id: "automatic-answer", content: [{ type: "text", text: "private continued answer marker" }]
  } });
  await event({ type: "stream_event", event: { type: "message_start", message: { id: "automatic-answer" } } });
  await event({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" } } });
  assert.ok(f.written.some(message => message.text === "private continued answer marker"));
  const interrupted = await f.provider.interruptTurn(f.context);
  assert.equal(interrupted.interrupted, true);
  // Stop ends the continued turn with Claude's interrupt, as Esc does, and keeps the process.
  assert.deepEqual([f.processes[0].interrupts, f.processes[0].stopped], [1, false]);
  assert.equal((await f.provider.sessionState(f.context)).turn.active, false);
  assert.ok(f.diagnostics.some(value => value.stage === "continued"));
  assert.ok(f.diagnostics.some(value => value.stage === "background_tasks" && value.backgroundTasks === 1));
  assert.ok(f.diagnostics.some(value => value.stage === "native_result"));
  assert.doesNotMatch(JSON.stringify(f.diagnostics), /private .* marker/);
  assert.ok(f.diagnostics.every(value => value.sessionId === "test" && value.conversationId));
});

test("Claude diagnostics cannot turn a logger failure into a conversation failure", async t => {
  const f = await fixture(t);
  const provider = createClaudeSessionAgentProvider({ ...f.providerOptions,
    logger: { info() { throw new Error("Log sink unavailable"); }, warn() { throw new Error("Log sink unavailable"); } }
  });
  await provider.sendMessage(f.context, { message: "Work", messageId: "logs-unavailable" });
  await f.processes[0].options.onEvent({ type: "result", subtype: "success", result: "Done" });
  await (await provider.open(f.context)).wait();
  assert.equal((await provider.sessionState(f.context)).turn.state, "completed");
});

test("Claude conversations work concurrently and stopping one leaves the other active", async t => {
  const f = await fixture(t);
  const temporary = await f.provider.createConversation(f.context);
  await Promise.all([
    f.provider.sendMessage(f.context, { message: "Main", messageId: "concurrent-main" }),
    f.provider.startConversationTurn(f.context, { conversationId: temporary.conversationId, message: "Temporary", messageId: "concurrent-temporary" })
  ]);
  assert.equal(f.processes.length, 2);
  const temporaryProcess = f.processes.find(process => process.options.sessionId === temporary.conversationId);
  const mainProcess = f.processes.find(process => process !== temporaryProcess);
  await f.provider.interruptTurn(f.context);
  // Stop ends Main's turn with Claude's interrupt and keeps its process; the temporary chat is untouched.
  assert.deepEqual([mainProcess.interrupts, mainProcess.stopped], [1, false]);
  assert.equal((await f.provider.sessionState(f.context)).turn.active, false);
  assert.deepEqual([temporaryProcess.interrupts, temporaryProcess.stopped], [0, false]);
  assert.equal((await f.provider.readConversation(f.context, { conversationId: temporary.conversationId })).status, "inProgress");
  await temporaryProcess.options.onEvent({ type: "result", subtype: "success", result: "Temporary completed" });
  assert.equal((await f.provider.waitForConversationTurn(f.context, { conversationId: temporary.conversationId })).text, "Temporary completed");
});

test("Claude recovers exact admission and temporary history without resending after restart", async (t) => {
  const f = await fixture(t);
  const temporary = await f.provider.createConversation(f.context);
  await f.provider.startConversationTurn(f.context, { conversationId: temporary.conversationId, message: "Temporary", messageId: "temp" });
  await writeHistory(f, temporary.conversationId, [
    { type: "user", uuid: nativeMessageId("temp"), message: { content: "Temporary" } },
    { type: "assistant", uuid: "answer", message: { id: "answer", content: [{ type: "text", text: "Recovered" }] } }
  ]);
  const stopped = [];
  const restored = createClaudeSessionAgentProvider({ ...f.providerOptions,
    stopExecution: async (id) => { stopped.push(id); return { scopeEmpty: true }; } });
  const read = await restored.readConversation(f.context, { conversationId: temporary.conversationId, messageId: "temp" });
  assert.equal(read.text, "Recovered");
  assert.equal(read.admitted, true);
  assert.deepEqual(stopped, ["test-0"]);
  assert.equal(f.processes.length, 1);
  assert.equal((await restored.closeSession(f.context)).processExitProof.exited, true);
  await restored.deleteConversation(f.context, { conversationId: temporary.conversationId });
  assert.equal(Object.hasOwn(f.context.session.metadata, `claude_conversation_${temporary.conversationId}`), false);
  await assert.rejects(restored.readConversation(f.context, { conversationId: temporary.conversationId }), /unavailable/u);
});

// After an unclean exit the saved execution ID belongs to an earlier local
// server, whose detached Claude process ended with it. The host's own stop
// proves that, so the chat stays usable instead of failing every read and send.
test("a local Claude chat whose process an unclean exit left saved stays usable with the host's own stop", async (t) => {
  const f = await fixture(t);
  const temporary = await f.provider.createConversation(f.context);
  await f.provider.startConversationTurn(f.context, { conversationId: temporary.conversationId, message: "Temporary", messageId: "temp" });
  await writeHistory(f, temporary.conversationId, [
    { type: "user", uuid: nativeMessageId("temp"), message: { content: "Temporary" } },
    { type: "assistant", uuid: "answer", message: { id: "answer", content: [{ type: "text", text: "Recovered" }] } }
  ]);
  assert.equal(JSON.parse(f.context.session.metadata[`claude_conversation_${temporary.conversationId}`]).executionId, "test-0");
  const restarted = createClaudeSessionAgentProvider({ ...f.providerOptions });
  const read = await restarted.readConversation(f.context, { conversationId: temporary.conversationId, messageId: "temp" });
  assert.equal(read.text, "Recovered");
  assert.equal(JSON.parse(f.context.session.metadata[`claude_conversation_${temporary.conversationId}`]).executionId, "");
  assert.equal((await restarted.closeSession(f.context)).ok, true);
});

test("Claude shutdown cannot restore a closed temporary chat from a cached main snapshot", async (t) => {
  const f = await fixture(t);
  const recovered = [];
  const provider = createClaudeSessionAgentProvider({ ...f.providerOptions,
    stopExecution: async (id) => { recovered.push(id); return { scopeEmpty: false }; } });
  await provider.sessionState(f.context);
  const temporary = await provider.createConversation(f.context);
  await provider.startConversationTurn(f.context, {
    conversationId: temporary.conversationId, message: "Temporary", messageId: "temp"
  });
  // Main polling retains its own snapshot while the temporary process is active.
  const stale = { ...f.context, session: structuredClone(f.context.session) };
  await provider.sessionState(stale);
  await provider.deleteConversation({ ...f.context, session: structuredClone(f.context.session) }, temporary);
  const key = `claude_conversation_${temporary.conversationId}`;
  assert.equal(Object.hasOwn(f.context.session.metadata, key), false);
  assert.equal(f.processes[0].stopped, true);

  assert.equal((await provider.closeProject()).ok, true);
  assert.deepEqual(recovered, [], "Closed execution must not be recovered from an old snapshot");
  assert.equal(Object.hasOwn(f.context.session.metadata, key), false);
});

test("Claude shutdown retains its resolved selection after main chat moves to Codex", async (t) => {
  const f = await fixture(t);
  const context = { ...f.context, assistantSelection: undefined };
  await f.provider.sendMessage(context, { message: "First", messageId: "before-changeover" });
  await f.processes[0].options.onEvent({ type: "result", subtype: "success", result: "Done", uuid: "done" });
  // Claude's turn ends (its checkpoint, then its completed record) before the person moves Main to Codex.
  await (await f.open()).wait();
  const claudeId = f.context.session.metadata.claude_conversation_id;
  const selection = JSON.stringify({ ...f.context.assistantSelection, engineId: "codex", agentId: "codex",
    modelProviderId: "deepseek", modelId: "deepseek-flash" });
  Object.assign(f.context.session.metadata, { assistant_selection: selection,
    agent_identity_provider: "codex", agent_identity_conversation_id: "retained-codex-thread" });
  for (const key of ["assistant_selection", "agent_identity_provider", "agent_identity_conversation_id"]) {
    await f.context.runtime.store.writeMetadataValue("test", key, f.context.session.metadata[key]);
  }
  const messages = structuredClone(f.written);

  assert.equal((await f.provider.invalidateRuntimes({}, { reason: "server-shutdown" })).ok, true);
  assert.equal(f.processes[0].stopped, true);
  // The ended turn stays completed and its stopped process is forgotten. (A turn that ends once the shutdown has
  // begun keeps its execution and active state for the next server: the next test.)
  const { executionId, state } = JSON.parse(f.context.session.metadata[`claude_conversation_${claudeId}`]);
  assert.deepEqual({ executionId, state }, { executionId: "", state: "completed" });
  assert.equal(f.context.session.metadata.assistant_selection, selection);
  assert.equal(f.context.session.metadata.agent_identity_provider, "codex");
  assert.equal(f.context.session.metadata.agent_identity_conversation_id, "retained-codex-thread");
  assert.deepEqual(f.written, messages);
  assert.equal(f.processes.length, 1, "Shutdown does not start another provider process");
});

test("a Claude Main turn that ends once the server's shutdown has begun makes no checkpoint, and the next server makes exactly one", async (t) => {
  const f = await fixture(t);
  const turnCheckpoints = () => f.checkpoints.filter(({ checkpointTurnId }) => checkpointTurnId);
  await f.provider.sendMessage(f.context, { message: "Work", messageId: "work" });
  const begun = f.provider.manager.beginShutdown();
  assert.equal(begun.ok, true, JSON.stringify(begun));
  assert.equal(f.processes[0].stopped, false, "beginning the shutdown stopped nothing");
  // The turn ends on its own while the rest of the server stops.
  await f.processes[0].options.onEvent({ type: "result", subtype: "success", result: "Done.", uuid: "done" });
  await (await f.open()).wait();
  assert.deepEqual(turnCheckpoints(), [], "the turn's end made no checkpoint");
  const claudeId = f.context.session.metadata.claude_conversation_id;
  const custody = () => {
    const { executionId, state } = JSON.parse(f.context.session.metadata[`claude_conversation_${claudeId}`]);
    return { executionId, state };
  };
  assert.deepEqual(custody(), { executionId: "test-0", state: "active" }, "the turn's end is left to the next server");
  assert.equal((await f.provider.invalidateRuntimes({}, { reason: "server-shutdown" })).ok, true);
  assert.equal(f.processes[0].stopped, true);
  assert.deepEqual(turnCheckpoints(), []);

  const recovered = [];
  const restarted = createClaudeSessionAgentProvider({ ...f.providerOptions,
    stopExecution: async (id) => { recovered.push(id); return { scopeEmpty: true }; } });
  assert.equal((await restarted.closeSession(f.context)).ok, true);
  assert.equal((await restarted.closeSession(f.context)).ok, true);
  assert.deepEqual(recovered, ["test-0"]);
  assert.deepEqual(turnCheckpoints().map(({ checkpointOutcome, status }) => ({ checkpointOutcome, status })),
    [{ checkpointOutcome: "interrupted", status: "ready" }], "the next server made the checkpoint once");
  assert.deepEqual(custody(), { executionId: "", state: "interrupted" });
});

test("Claude recovery discovers saved processes created after its supplied snapshot", async (t) => {
  const f = await fixture(t);
  await f.provider.sessionState(f.context);
  const stale = { ...f.context, session: structuredClone(f.context.session) };
  const temporary = await f.provider.createConversation(f.context);
  await f.provider.startConversationTurn(f.context, {
    conversationId: temporary.conversationId, message: "Temporary", messageId: "temp"
  });
  const recovered = [];
  const restarted = createClaudeSessionAgentProvider({ ...f.providerOptions,
    stopExecution: async (id) => { recovered.push(id); return { scopeEmpty: true }; } });
  assert.equal((await restarted.closeSession(stale)).ok, true);
  assert.deepEqual(recovered, [f.processes[0].executionId]);
  const saved = JSON.parse(f.context.session.metadata[`claude_conversation_${temporary.conversationId}`]);
  assert.equal(saved.executionId, "");
  assert.equal(saved.state, "interrupted");
});

test("Claude admission inspection uses the shared contract and native history prevents duplicate sends", async (t) => {
  const f = await fixture(t);
  const ready = await f.provider.ensureSession(f.context);
  await writeHistory(f, ready.thread.id, [{ type: "user", uuid: nativeMessageId("accepted"), message: { content: "accepted" } }]);
  const inspected = await f.provider.inspectMessageAdmission(f.context, { messageId: "accepted", threadId: ready.thread.id });
  assert.equal(inspected.admission, "accepted");
  assert.equal(inspected.turnId, nativeMessageId("accepted"));
  assert.equal((await f.provider.sendMessage(f.context, { message: "accepted", messageId: "accepted" })).duplicate, true);
  assert.equal(f.processes.length, 0, "An already accepted message does not start a process or send again");
});

test("Claude bounded helpers use the selected Haiku without tools or the project's command environment", async (t) => {
  const f = await fixture(t);
  f.context.assistantSelection = { ...f.context.assistantSelection, modelId: "haiku", variantId: "" };
  const executionProfile = await f.provider.resolveExecutionProfile(f.context, { profileId: "helper", workloadId: "commit_title" });
  f.behavior.afterSend = (native) => native.options.onEvent({ type: "result", subtype: "success", result: "Fix the title", uuid: "title" });
  const result = await f.provider.runDetachedChatTurn(f.context, { prompt: "Write a title", executionProfile });
  assert.equal(result.text, "Fix the title");
  assert.equal(result.executionProfile.model, "haiku");
  assert.equal(f.processes[0].options.toolFree, true);
  assert.equal(f.processes[0].options.workdir, f.root);
  assert.equal(f.written.length, 0);
  await f.provider.deleteConversation(f.context, { conversationId: result.conversationId });
});

test("Claude renewal uses the main native history and verifies the approved fresh-thread acknowledgement", async (t) => {
  const f = await fixture(t);
  const source = { authority: "github", ref: "refs/heads/main", commit: "a".repeat(40) };
  const handover = sessionRenewalManualHandoverTemplate({ source });
  const handoverHash = sessionRenewalHandoverHash(handover);
  f.behavior.afterSend = (native) => native.options.onEvent({ type: "result", subtype: "success", result: handover, uuid: "handover" });
  const generated = await f.provider.generateSessionRenewalHandover(f.context, { operationId: "renew-one", source });
  assert.equal(generated.handoverHash, handoverHash);
  assert.equal(generated.processExitProof.exited, true);
  assert.equal(f.written.length, 0);
  const successor = await fixture(t);
  successor.behavior.afterSend = (native) => native.options.onEvent({ type: "result", subtype: "success", uuid: "ack", structured_output: {
    schemaVersion: "vibe64.session-renewal-acknowledgement.v1", status: "ready", handoverHash, sourceCommit: source.commit, message: "Ready."
  } });
  const seeded = await successor.provider.seedSessionRenewalHandover(successor.context, {
    operationId: "renew-one", source, handover, handoverHash, forbiddenThreadId: generated.threadId
  });
  assert.equal(seeded.acknowledgement.status, "ready");
  assert.equal(seeded.freshThread, true);
  assert.equal(successor.context.session.metadata.agent_briefing_delivered, "yes");
  assert.equal(successor.processes[0].stopped, true);
  assert.equal(successor.written.length, 0);
});

test("Claude seeds a hidden renewal successor that ordinary session reads refuse", async (t) => {
  const source = { authority: "github", ref: "refs/heads/main", commit: "a".repeat(40) };
  const handover = sessionRenewalManualHandoverTemplate({ source });
  const handoverHash = sessionRenewalHandoverHash(handover);
  const successor = await fixture(t);
  const { runtime, session } = successor.context;
  // A confirmed renewal's successor stays renewal_pending, and private, until the renewal commits.
  await runtime.store.writeMetadataValue("test", "renewal_id", "renewal-hidden-claude");
  await runtime.store.writeMetadataValue("test", "renewed_from", "predecessor");
  await writeFile(runtime.store.paths("test").statusPath, "renewal_pending\n");
  Object.assign(session, await runtime.store.readSessionForRenewal("test"));
  runtime.getSession = (id) => runtime.store.readSession(id);
  await assert.rejects(runtime.getSessionWithoutSource("test"), { code: "vibe64_session_renewal_private" });
  await assert.rejects(runtime.store.conversationMessageIdExists("test", "any"), { code: "vibe64_session_renewal_private" });
  successor.behavior.afterSend = (native) => native.options.onEvent({ type: "result", subtype: "success", uuid: "ack", structured_output: {
    schemaVersion: "vibe64.session-renewal-acknowledgement.v1", status: "ready", handoverHash, sourceCommit: source.commit, message: "Ready."
  } });

  const seeded = await successor.provider.seedSessionRenewalHandover(successor.context, {
    operationId: "renew-hidden", source, handover, handoverHash, forbiddenThreadId: "thread-old"
  });

  assert.equal(seeded.acknowledgement.status, "ready");
  assert.equal(seeded.freshThread, true);
  const saved = await runtime.store.readSessionForRenewal("test");
  assert.equal(saved.status, "renewal_pending", "seeding never exposes the successor");
  assert.equal(saved.metadata.agent_renewal_seed_handover_hash, handoverHash);
  assert.equal(saved.metadata.agent_briefing_delivered, "yes");
  assert.equal(successor.written.length, 0);
});

test("Claude renewal failures allow the shared manual handover recovery without losing the old conversation", async (t) => {
  const f = await fixture(t);
  const source = { authority: "github", ref: "refs/heads/main", commit: "a".repeat(40) };
  const ready = await f.provider.ensureSession(f.context);
  f.behavior.afterSend = (native) => native.options.onEvent({
    type: "result", subtype: "error_during_execution", is_error: true,
    errors: ["Start a new session to continue."], uuid: "refused"
  });
  await assert.rejects(f.provider.generateSessionRenewalHandover(f.context, { operationId: "renew-refused", source }), {
    code: "vibe64_session_renewal_turn_failed"
  });
  assert.equal(f.processes[0].stopped, true);
  assert.equal(f.context.session.metadata.claude_conversation_id, ready.thread.id);
  assert.equal(f.written.length, 0);
});

test("Vibe64 supplies its managed account execution policy to the shared Claude status reader", async () => {
  const status = await readClaudeCodeAuthStatus({
    env: { VIBE64_CLAUDE_COMMAND: "/managed/claude" }, credentialHome: { home: "/home/fixture" },
    commandRunner: async input => {
      assert.equal(input.actor, "app");
      assert.equal(input.command, "/managed/claude");
      assert.equal(input.cwd, "/home/fixture");
      assert.deepEqual(input.allowedRoots, ["/home/fixture"]);
      assert.equal(input.inheritProcessEnv, false);
      assert.equal(input.mode, "capture");
      assert.equal(input.purpose, "account");
      assert.equal(input.envPolicy, "auth");
      assert.deepEqual(input.runtimes, ["operator-clis", "node26"]);
      // Resources names the account-wide read instead of an unnamed task.
      assert.deepEqual(input.execution, { label: "Checking the Claude sign-in", operationId: "claude-auth-status" });
      return { ok: true, stdout: '{"loggedIn":true,"email":"owner@example.test"}' };
    }
  });
  assert.equal(status.email, "owner@example.test");
});

// Claude Code's sign-in read commits nothing, so it names no one in Git: Vibe64 starts Claude Code alone, without
// first reading the person's Git name and email.
test("the Claude sign-in read starts Claude Code alone, reading no Git identity for it", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "v64-claude-status-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const command = path.join(home, "claude");
  await writeFile(command, "#!/bin/sh\nprintf '%s' '{\"loggedIn\":true,\"email\":\"owner@example.test\"}'\n", { mode: 0o755 });
  const recorded = recordChildProcessStarts();
  t.after(() => recorded.stop());
  const status = await readClaudeCodeAuthStatus({ env: { PATH: process.env.PATH, VIBE64_CLAUDE_COMMAND: command },
    credentialHome: { home } });
  recorded.stop();
  assert.equal(status.email, "owner@example.test", JSON.stringify(status));
  assert.deepEqual(recorded.starts.filter(({ command: started }) => path.basename(started) === "git"), [],
    JSON.stringify(recorded.starts));
});

test("Claude Main follows the current workspace account after stopping its previous process and preserves history across restart", async (t) => {
  const f = await fixture(t);
  const original = await f.provider.describeProvider(f.context);
  await f.provider.sendMessage(f.context, { message: "Work", messageId: "owned" });
  await f.provider.closeSession(f.context);
  const restarted = createClaudeSessionAgentProvider(f.providerOptions);
  assert.equal((await restarted.describeProvider(f.context)).accountIdentitySignature, original.accountIdentitySignature);
  await restarted.sendMessage(f.context, { message: "Continue", messageId: "resume" });
  assert.equal(f.processes[1].options.resume, true);
  f.behavior.account = { ...f.behavior.account, email: "someone-else@example.test" };
  const changed = await restarted.describeProvider(f.context);
  assert.notEqual(changed.accountIdentitySignature, original.accountIdentitySignature);
  f.processes[1].stopAllowed = false;
  await assert.rejects(restarted.sendMessage(f.context, { message: "Current account", messageId: "other" }),
    (error) => error.code === "vibe64_claude_stop_unconfirmed");
  assert.equal(f.processes.length, 2, "Unconfirmed cleanup cannot start another authenticated process");
  f.processes[1].stopAllowed = true;
  await restarted.sendMessage(f.context, { message: "Current account", messageId: "other" });
  assert.equal(f.processes[1].stopped, true);
  assert.equal(f.processes[2].options.resume, true);
  assert.equal(f.processes[2].options.sessionId, f.processes[0].options.sessionId);
  await restarted.closeSession(f.context);
  const changedRestart = createClaudeSessionAgentProvider(f.providerOptions);
  assert.equal((await changedRestart.describeProvider(f.context)).accountIdentitySignature, changed.accountIdentitySignature);
  await changedRestart.sendMessage(f.context, { message: "Continue on the current account", messageId: "current-resume" });
  assert.equal(f.processes[3].options.resume, true);
  assert.equal(f.processes[3].options.sessionId, f.processes[0].options.sessionId);
  assert.equal(f.processes.length, 4);
});

test("Claude requires an authenticated account identity before starting a native conversation", async (t) => {
  const f = await fixture(t);
  f.behavior.account = { loggedIn: false };
  await assert.rejects(f.provider.sendMessage(f.context, { message: "Work" }),
    (error) => error.code === "vibe64_claude_account_required");
  assert.equal(f.processes.length, 0);
});

test("Claude account inspection failures do not ask a connected user to sign in again", async (t) => {
  const f = await fixture(t);
  for (const detail of ["spawn claude EACCES", "Claude auth status timed out.", "Claude Code returned an invalid account status."]) {
    f.behavior.account = { loggedIn: false, error: detail };
    await assert.rejects(f.provider.sendMessage(f.context, { message: "Work" }), error => {
      assert.equal(error.code, "vibe64_claude_account_status_failed");
      assert.match(error.message, /account status could not be checked/);
      assert.ok(error.message.includes(detail));
      assert.doesNotMatch(error.message, /Sign in/);
      return true;
    });
  }
  assert.equal(f.processes.length, 0);
});



test("Claude model settings use the current workspace account without requiring the previous login", async t => {
  const f = await fixture(t);
  await f.provider.sendMessage(f.context, { message: "Work", messageId: "before-account-change" });
  const before = await f.provider.sessionState(f.context);
  await f.provider.invalidateRuntimes({}, { provider: "claude", reason: "claude-auth-change" });
  f.behavior.account = { ...f.behavior.account, email: "current@example.test" };
  const next = defineVibe64AssistantSelection({ ...f.context.assistantSelection, modelId: "haiku", variantId: "" });
  const selected = { ...f.context, assistantSelection: next,
    session: { ...f.context.session, metadata: { ...f.context.session.metadata, assistant_selection: JSON.stringify(next) } } };
  const changed = await f.provider.updateSessionSettings(selected, { threadId: before.thread.id, model: next.modelId, effort: next.variantId });
  assert.notEqual(changed.ok, false, JSON.stringify(changed));
  assert.equal(f.processes[0].stopped, true);
  await f.provider.sendMessage(selected, { message: "Continue", messageId: "after-account-change" });
  const resumed = f.processes.at(-1);
  assert.equal(resumed.options.sessionId, before.thread.id);
  assert.equal(resumed.options.resume, true);
  assert.equal(resumed.options.model, "haiku");
});

test("Claude temporary chats keep working across an account change, on the current account and with their history", async t => {
  const f = await fixture(t);
  const temporary = await f.provider.createConversation(f.context);
  await f.provider.startConversationTurn(f.context, {
    conversationId: temporary.conversationId, message: "Work", messageId: "before-account-change"
  });
  const original = f.processes.at(-1);
  // An account change stops and waits on nothing: the running turn keeps its process and finishes.
  await f.provider.invalidateRuntimes({}, { provider: "claude", reason: "claude-auth-change" });
  assert.equal(original.stopped, false);
  f.behavior.account = { ...f.behavior.account, email: "current@example.test" };
  await original.options.onEvent({ type: "result", subtype: "success", result: "Done." });
  assert.equal(original.stopped, false);
  // The chat's next turn applies the account guard at its idle admission: it continues the same
  // Claude conversation on the current account.
  const next = await f.provider.startConversationTurn(f.context, {
    conversationId: temporary.conversationId, message: "Continue", messageId: "after-account-change"
  });
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.started, true);
  const current = f.processes.at(-1);
  assert.notEqual(current, original);
  assert.equal(current.options.sessionId, original.options.sessionId);
  assert.equal(current.options.resume, true);
  assert.equal(current.lastInput.message, "Continue");
});

test("Claude next-turn settings reach the retained native owner while the current turn stays active", async t => {
  const f = await fixture(t);
  const sent = await f.provider.sendMessage(f.context, { message: "Keep working", messageId: "active-settings" });
  assert.notEqual(sent.ok, false, JSON.stringify(sent));
  const before = await f.provider.sessionState(f.context);
  assert.equal(before.turn.active, true);
  const native = f.processes[0];
  const initialRequests = native.requests.length;
  const initialMessages = f.written.length;
  const next = defineVibe64AssistantSelection({ ...f.context.assistantSelection, modelId: "haiku", variantId: "" });
  const selected = { ...f.context, assistantSelection: next,
    session: { ...f.context.session, metadata: { ...f.context.session.metadata, assistant_selection: JSON.stringify(next) } } };
  const changed = await f.provider.updateSessionSettings(selected, { threadId: before.thread.id, model: next.modelId, effort: next.variantId });
  assert.notEqual(changed.ok, false, JSON.stringify(changed));
  assert.equal(f.processes.length, 1);
  assert.equal(native.stopped, false);
  assert.deepEqual(native.requests.slice(initialRequests).map(({ subtype }) => subtype), ["apply_flag_settings", "set_model"]);
  assert.deepEqual(native.requests.at(-1), { subtype: "set_model", model: "haiku" });
  assert.equal(native.requests.at(-2).settings.effortLevel, null);
  const after = await f.provider.sessionState(selected);
  assert.equal(after.turn.active, true);
  assert.equal(after.thread.id, before.thread.id);
  assert.equal(after.turn.turnId, before.turn.turnId);
  assert.equal(f.written.length, initialMessages, "settings are not submitted as a new chat or goal command");
});

test("Claude changes model and effort through native controls without restarting the conversation", async (t) => {
  const f = await fixture(t);
  const first = await f.provider.sendMessage(f.context, { message: "Hello", messageId: "initial" });
  await f.processes[0].options.onEvent({ type: "result", subtype: "success", result: "Ready." });
  await (await f.open()).wait();
  const native = f.processes[0];
  const requests = [];
  native.client.request = async (request) => { requests.push(request); return {}; };
  f.context.assistantSelection = defineVibe64AssistantSelection({ ...f.context.assistantSelection, modelId: "haiku", variantId: "" });
  await f.context.runtime.store.writeMetadataValue("test", "assistant_selection", JSON.stringify(f.context.assistantSelection));
  const second = await f.provider.ensureSession(f.context);
  assert.equal(second.thread.id, first.thread.id);
  assert.deepEqual(requests.map(({ subtype }) => subtype), ["apply_flag_settings", "set_model"]);
  assert.equal(requests[0].settings.effortLevel, null);
  assert.deepEqual(requests[1], { subtype: "set_model", model: "haiku" });
  f.context.assistantSelection = defineVibe64AssistantSelection({ ...f.context.assistantSelection, modelId: "sonnet", variantId: "low" });
  await f.context.runtime.store.writeMetadataValue("test", "assistant_selection", JSON.stringify(f.context.assistantSelection));
  await f.provider.ensureSession(f.context);
  assert.equal(requests.at(-2).settings.effortLevel, "low");
  assert.equal(f.processes.length, 1);
  assert.equal(native.stopped, false);
  await f.provider.sendMessage(f.context, { message: "Continue", messageId: "switched" });
  assert.equal(f.processes.length, 1);
  assert.equal(requests.length, 4);
});

test("Claude retires a process when its settings change is only partially accepted", async (t) => {
  const f = await fixture(t);
  await f.provider.sendMessage(f.context, { message: "Hello", messageId: "initial" });
  await f.processes[0].options.onEvent({ type: "result", subtype: "success", result: "Ready." });
  await (await f.open()).wait();
  const native = f.processes[0];
  native.client.request = async (request) => {
    if (request.subtype === "apply_flag_settings") throw new Error("Settings rejected");
    return {};
  };
  f.context.assistantSelection = { ...f.context.assistantSelection, modelId: "haiku", variantId: "" };
  await assert.rejects(f.provider.ensureSession(f.context), /Settings rejected/u);
  assert.equal(native.stopped, true);
  await f.provider.sendMessage(f.context, { message: "Retry", messageId: "retry-settings" });
  assert.equal(f.processes.length, 2);
  assert.equal(f.processes[1].options.model, "haiku");
});

// Claude Code's get_usage answer from the usage endpoint keeps its `limits` list;
// an answer seeded from old response headers drops it and is not a current reading.
const claudeEndpointUsage = Object.freeze({ rate_limits_available: true,
  rate_limits: { seven_day: { utilization: 25 }, limits: [] } });

test("Claude reads allowance through an already owned process and the model list from a Claude started for it", async (t) => {
  const f = await fixture(t);
  await f.provider.sendMessage(f.context, { message: "Hello", messageId: "initial" });
  await f.processes[0].options.onEvent({ type: "result", subtype: "success", result: "Ready." });
  await (await f.open()).wait();
  const native = f.processes[0];
  native.client.request = async (request) => {
    assert.equal(request.subtype, "get_usage");
    return claudeEndpointUsage;
  };
  // A conversation's process knows the models of the Claude Code it started with, so the
  // list comes from a temporary Claude started for the read.
  assert.equal((await f.provider.capabilities(f.context)).modelProviders[0].models.length, 2);
  assert.equal(f.processes.length, 2);
  assert.equal(f.processes[1].options.accountQuery, "catalogue");
  assert.equal((await f.provider.readPlanUsage(f.context)).windows[0].remainingPercent, 75);
  assert.equal(f.processes.length, 2, "the allowance came from the conversation's own process");
  assert.equal(native.stopped, false);
  await f.provider.invalidateRuntimes({}, { provider: "claude", reason: "claude-auth-change" });
  assert.equal(native.stopped, false, "an account change stops no conversation's process");
});

// A turn that is still reasoning, then the rest of that reasoning and its answer.
async function startReasoning(receive, id) {
  await receive({ type: "stream_event", event: { type: "message_start", message: { id } } });
  await receive({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking" } } });
  await receive({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { thinking: "First the schema," } } });
}
async function finishReasoning(receive, id) {
  await receive({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { thinking: " then the routes." } } });
  await receive({ type: "stream_event", event: { type: "content_block_stop", index: 0 } });
  await receive({ type: "assistant", uuid: `${id}-thinking`, message: { id, content: [{ type: "thinking", thinking: "First the schema, then the routes." }] } });
  await receive({ type: "assistant", uuid: `${id}-answer`, message: { id: `${id}-answer`, content: [{ type: "text", text: "Both are fine." }] } });
  await receive({ type: "result", subtype: "success", result: "Both are fine." });
}
// Counts Stops that reach the process: only explicit Stop, Cancel, Close or a server shutdown may send one.
/**
 * A goal intent as a restart long after its last resume reads it: each resume it carries is moved back past the
 * crash-loop window, so the next restart resumes the goal again (claudeGoalRestart.unit.test.js covers the window).
 */
function longAfterLastResume(intent) {
  const earlier = at => at ? new Date(Date.parse(at) - TURN_RESUME_LOOP_WINDOW_MS).toISOString() : at;
  return { ...intent, interruptions: intent.interruptions?.map(entry => ({ ...entry, resumedAt: earlier(entry.resumedAt) })) };
}

function countInterrupts(native) {
  const interrupt = native.client.interrupt;
  const counted = { interrupts: 0 };
  native.client.interrupt = async () => { counted.interrupts += 1; return interrupt(); };
  return counted;
}

test("a dropped, reconnecting or reloaded browser never stops Main's reasoning Claude turn", async (t) => {
  const f = await fixture(t);
  await f.provider.sendMessage(f.context, { message: "Think it through", messageId: "reasoning" });
  const main = f.processes[0];
  const counted = countInterrupts(main);
  await startReasoning(main.options.onEvent, "reasoning-api");
  // The page loses its connection, so its subscription ends. Reconnecting or reloading, it opens the
  // conversation again and asks for everything it shows: the assistant check, the session, the
  // conversation, its goal, the message's receipt and the plan allowance (read through this process).
  const dropped = await f.open();
  (await dropped.subscribe(() => {}))();
  const page = await f.open();
  const unsubscribe = await page.subscribe(() => {});
  t.after(unsubscribe);
  await f.provider.ensureSession(f.context);
  assert.equal((await f.provider.sessionState(f.context)).turn.active, true);
  await page.read();
  await f.provider.readGoal(f.context);
  await f.provider.inspectMessageAdmission(f.context, { messageId: "reasoning" });
  await f.provider.readPlanUsage(f.context);
  assert.equal(main.stopped, false, "a browser read stopped the reasoning turn's process");
  assert.equal(counted.interrupts, 0, "a browser read interrupted the reasoning turn");
  await finishReasoning(main.options.onEvent, "reasoning-api");
  await page.wait();
  assert.deepEqual((await f.provider.readConversation(f.context)).messages.map(({ role, text }) => [role, text]), [
    ["thinking", "First the schema, then the routes."], ["assistant", "Both are fine."]
  ]);
  assert.equal(f.checkpoints.at(-1).status, "ready");
  assert.equal(main.stopped, false);
  assert.equal(counted.interrupts, 0);
});

test("a dropped, reconnecting or reloaded browser never stops a temporary chat's reasoning Claude turn", async (t) => {
  const f = await fixture(t, { scopedConversations: true });
  f.context.routingConversationId = "reasoning-temporary";
  const { conversationId } = await f.provider.createConversation(f.context, { persistent: true });
  const started = await f.provider.startConversationTurn(f.context, { conversationId, persistent: true,
    message: "Think it through", messageId: "temporary-reasoning" });
  const native = f.processes[0];
  const counted = countInterrupts(native);
  await startReasoning(native.options.onEvent, "temporary-reasoning-api");
  // A reconnected or reloaded page reads the chat again and the plan allowance (through this process).
  const live = await f.provider.readConversation(f.context, { conversationId, persistent: true });
  assert.equal(live.status, "inProgress");
  await f.provider.readPlanUsage(f.context);
  assert.equal(native.stopped, false, "a browser read stopped the temporary chat's process");
  assert.equal(counted.interrupts, 0, "a browser read interrupted the temporary chat's turn");
  await finishReasoning(native.options.onEvent, "temporary-reasoning-api");
  const finished = await f.provider.waitForConversationTurn(f.context, { conversationId, runId: started.runId, persistent: true });
  assert.equal(finished.status, "completed", JSON.stringify(finished));
  assert.equal(finished.text, "Both are fine.");
  assert.equal(native.stopped, false);
  assert.equal(counted.interrupts, 0);
});

test("Claude configured defaults do not start a model discovery process", async (t) => {
  const f = await fixture(t);
  const catalog = defineVibe64AssistantCapabilities(await f.provider.capabilities(f.context, { configuredOnly: "true" }));
  assert.equal(catalog.modelProviders.find(({ id }) => id === "anthropic").connected, true);
  assert.equal(catalog.defaults.modelId, "sonnet");
  assert.equal(f.processes.length, 0);
  assert.equal((await f.provider.capabilities(f.context)).modelProviders[0].models.length, 2);
  assert.equal(f.processes.length, 1, "full configuration still reads the native model catalogue");
  assert.equal(f.processes[0].options.accountQuery, "catalogue");
});

test("Claude retains failed catalog cleanup and retries it before another query or account change", async (t) => {
  const f = await fixture(t);
  const provider = createClaudeSessionAgentProvider({ ...f.providerOptions,
    createProcess: async (options) => {
      const native = await f.providerOptions.createProcess(options);
      native.stopAllowed = false;
      return native;
    }
  });
  await assert.rejects(provider.capabilities(f.context), /could not be stopped|cleanup could not be confirmed/u);
  await assert.rejects(provider.capabilities(f.context), /could not be stopped|cleanup could not be confirmed/u);
  assert.equal(f.processes.length, 1);
  f.processes[0].stopAllowed = true;
  assert.equal((await provider.invalidateRuntimes({}, { provider: "claude", reason: "claude-auth-change" })).ok, true);
  assert.equal(f.processes[0].stopped, true);
});

test("A failed Claude usage request still cleans up before an account change", async (t) => {
  const f = await fixture(t);
  const requested = Promise.withResolvers();
  const response = Promise.withResolvers();
  const provider = createClaudeSessionAgentProvider({ ...f.providerOptions,
    createProcess: async (options) => {
      const native = await f.providerOptions.createProcess(options);
      native.client.request = async () => { requested.resolve(); return response.promise; };
      return native;
    }
  });
  const usage = provider.readPlanUsage(f.context);
  const rejectedUsage = assert.rejects(usage, /Native usage unavailable/u);
  await requested.promise;
  response.reject(new Error("Native usage unavailable"));
  await rejectedUsage;
  const retired = provider.invalidateRuntimes({}, { provider: "claude", reason: "claude-auth-change" });
  assert.equal((await retired).ok, true);
  assert.equal(f.processes[0].stopped, true);
});

test("Claude goals use native commands, preserve the goal on pause and reject stale actions", async (t) => {
  const f = await fixture(t);
  let timestamp = Date.now();
  f.behavior.afterSend = async (native, message) => {
    const directory = path.join(f.root, "config", "projects", native.options.workdir.replace(/[^a-zA-Z0-9]/gu, "-"));
    await mkdir(directory, { recursive: true });
    const condition = message.slice(6);
    await writeFile(path.join(directory, `${native.options.sessionId}.jsonl`), nativeGoalFrames(native, condition, timestamp++).map(JSON.stringify).join("\n") + "\n");
    if (condition === "clear") await native.options.onEvent({ type: "result", subtype: "success", local_command: "goal", user_message_uuid: native.lastInput.messageId, result: "" });
  };
  const started = await f.provider.updateGoal(f.context, { action: "set", objective: "Tests pass" });
  assert.equal(f.processes[0].lastInput.message, "/goal Tests pass");
  assert.equal(started.goal.status, "active");
  const action = { threadId: started.threadId, objective: started.goal.objective, createdAt: started.goal.createdAt };
  await assert.rejects(f.provider.updateGoal(f.context, { ...action, action: "pause", createdAt: -1 }), /goal changed/u);
  const paused = await f.provider.updateGoal(f.context, { ...action, action: "pause" });
  assert.equal(f.processes[0].stopped, true);
  assert.equal(paused.goal.status, "paused");
  const resumed = await f.provider.updateGoal(f.context, { ...action, action: "resume" });
  assert.equal(f.processes[1].options.resume, true);
  assert.equal(resumed.goal.status, "active");
  const cancelled = await f.provider.updateGoal(f.context, { action: "cancel", threadId: resumed.threadId,
    objective: resumed.goal.objective, createdAt: resumed.goal.createdAt });
  assert.equal(cancelled.goal, null);
  assert.equal(f.processes.at(-1).lastInput.message, "/goal clear");
  await assert.rejects(f.provider.updateGoal(f.context, { action: "set", objective: "Tests pass", tokenBudget: 100 }), /token budget/u);
});


test("Claude helper choices apply to new tasks without changing an already resolved task", async (t) => {
  const f = await fixture(t);
  f.context.assistantSelection = { ...f.context.assistantSelection, modelId: "sonnet" };
  const selected = await f.provider.resolveExecutionProfile(f.context, { profileId: "helper", workloadId: "commit_title" });
  assert.equal(selected.model, "sonnet");
  assert.equal(selected.thinking, f.context.assistantSelection.variantId);
  f.context.assistantSelection = { ...f.context.assistantSelection, modelId: "haiku", variantId: "" };
  assert.equal((await f.provider.resolveExecutionProfile(f.context, { profileId: "helper", workloadId: "commit_title" })).model, "haiku");
  f.behavior.afterSend = (native) => native.options.onEvent({ type: "result", subtype: "success", result: "Title", uuid: "title" });
  await f.provider.runDetachedChatTurn(f.context, { prompt: "Write a title", executionProfile: selected });
  assert.equal(f.processes.at(-1).options.model, "sonnet");
  assert.equal(f.processes.at(-1).requests.at(-1).model, "sonnet");
  assert.equal(f.processes.at(-1).options.toolFree, true);
  f.context.assistantSelection = { ...f.context.assistantSelection, modelId: "unavailable" };
  await assert.rejects(f.provider.resolveExecutionProfile(f.context, { profileId: "helper", workloadId: "commit_title" }), /helper model is unavailable/u);
});


test("Claude reads a historical rewound branch and its subsequent replies without exposing Undo", async (t) => {
  const f = await fixture(t);
  const ready = await f.provider.ensureSession(f.context);
  for (const messageId of ["first", "second"]) {
    await f.provider.sendMessage(f.context, { message: messageId, messageId });
    await f.processes[0].options.onEvent({ type: "result", subtype: "success", result: "Done." });
  }
  const first = nativeMessageId("first");
  const second = nativeMessageId("second");
  const frames = [
    { type: "user", uuid: first, parentUuid: null, message: { content: "First" } },
    { type: "assistant", uuid: "answer-1", parentUuid: first, message: { content: [{ type: "text", text: "Retained" }] } },
    { type: "user", uuid: second, parentUuid: "answer-1", message: { content: "Second" } },
    { type: "assistant", uuid: "answer-2", parentUuid: second, message: { content: [{ type: "text", text: "Discarded" }] } }
  ];
  await writeHistory(f, ready.thread.id, frames);
  frames.push({ type: "last-prompt", leafUuid: "answer-1", explicit: true, rewound: true });
  await writeHistory(f, ready.thread.id, frames);
  assert.equal(typeof f.provider.rewindConversation, "undefined");
  let history = await readClaudeHistory({ configRoot: path.join(f.root, "config"), workdir: f.context.session.metadata.source_path, conversationId: ready.thread.id });
  assert.deepEqual(history.userIds, [first]);
  assert.deepEqual(history.messages.map((message) => message.text), ["Retained"]);
  frames.push(
    { type: "user", uuid: nativeMessageId("replacement"), parentUuid: "answer-1", message: { content: "Replacement" } },
    { type: "assistant", uuid: "answer-3", parentUuid: nativeMessageId("replacement"), message: { content: [{ type: "text", text: "New branch" }] } }
  );
  await writeHistory(f, ready.thread.id, frames);
  history = await readClaudeHistory({ configRoot: path.join(f.root, "config"), workdir: f.context.session.metadata.source_path, conversationId: ready.thread.id });
  assert.deepEqual(history.messages.map((message) => message.text), ["Retained", "New branch"]);
  const inspected = await readClaudeHistory({ configRoot: path.join(f.root, "config"), workdir: f.context.session.metadata.source_path,
    conversationId: ready.thread.id, includeUserMessages: true, includeFinalCarriers: true });
  assert.deepEqual(inspected.userMessages, [{ id: first, text: "First" }, { id: nativeMessageId("replacement"), text: "Replacement" }],
    "Opt-in input custody follows the same original selected rewind branch");
  assert.deepEqual(inspected.structuredOutputs, []);
  assert.deepEqual(inspected.completedResults, []);
  assert.deepEqual(inspected.failedResults, []);
});


test("persistent Claude waits beyond three minutes but retains completion, Stop and bounded deadlines", async (t) => {
  const f = await fixture(t, { scopedConversations: true });
  for (const outcome of ["complete", "stop", "deadline", "helper"]) {
    const abort = new AbortController();
    const context = { assistantSelection: f.context.assistantSelection, signal: abort.signal, sessionId: "persistent_wait",
      assistantScope: { id: "persistent_wait", stableContext: "Answer the supplied request.", environment: {}, workdir: f.root, runtimeRoot: path.join(f.root, "wait-runtime") } };
    const executionProfile = outcome === "helper"
      ? await f.provider.resolveExecutionProfile(context, { profileId: "helper", workloadId: "request_routing" }) : undefined;
    const { conversationId } = await f.provider.createConversation(context, { persistent: true, executionProfile });
    await f.provider.startConversationTurn(context, { conversationId, persistent: true, executionProfile,
      message: "Investigate", messageId: outcome });
    const subscribed = Promise.withResolvers();
    const addListener = abort.signal.addEventListener.bind(abort.signal);
    t.mock.method(abort.signal, "addEventListener", (...args) => {
      addListener(...args);
      subscribed.resolve();
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let settled = false;
      const pending = f.provider.waitForConversationTurn(context, {
        conversationId, ...(["deadline", "helper"].includes(outcome) ? { timeoutMs: 200_000 } : {})
      });
      void pending.then(() => { settled = true; }, () => { settled = true; });
      await subscribed.promise;
      t.mock.timers.tick(outcome === "helper" ? executionProfile.limits.timeoutMs - 1 : 180_001);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(settled, false, "retained interactive work has no default Helper deadline");
      if (outcome === "complete") {
        await f.processes.at(-1).options.onEvent({ type: "result", subtype: "success", result: "Finished" });
        assert.equal((await pending).status, "completed");
      } else if (outcome === "stop") {
        abort.abort();
        assert.equal((await pending).status, "interrupted");
      } else {
        t.mock.timers.tick(outcome === "helper" ? 1 : 19_999);
        await assert.rejects(pending, /time limit/);
        assert.equal(f.processes.at(-1).stopped, true, "deadline failure waits for native Stop proof");
      }
    } finally {
      t.mock.timers.reset();
      await f.provider.stopConversation(context, { conversationId });
    }
  }
});

test("temporary Claude accepts active-turn steering in its existing native conversation", async (t) => {
  const f = await fixture(t, { scopedConversations: true });
  const forwarded = [];
  f.context.routingConversationId = "saved-temporary";
  f.context.onEvent = event => { if (event.type === "message") forwarded.push(structuredClone(event)); };
  const { conversationId } = await f.provider.createConversation(f.context, { persistent: true });
  const first = await f.provider.startConversationTurn(f.context, { conversationId, persistent: true, message: "Investigate", messageId: "first" });
  const guided = await f.provider.startConversationTurn(f.context, { conversationId, persistent: true, steer: true, message: "Read logs first", messageId: "guidance" });
  assert.equal(guided.ok, true);
  assert.equal(guided.runId, first.runId);
  assert.equal(f.processes.length, 1);
  assert.equal(f.processes[0].lastInput.message, `${PERSON_STEER_LABEL}\n\nRead logs first`);
  const receive = f.processes[0].options.onEvent;
  await receive({ type: "stream_event", event: { type: "message_start", message: { id: "temporary-api" } } });
  await receive({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text" } } });
  await receive({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { text: "Reading the logs." } } });
  await receive({ type: "assistant", uuid: "temporary-frame", message: { id: "temporary-api", content: [{ type: "text", text: "Reading the logs." }] } });
  await receive({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "tool_use" } } });
  assert.equal(forwarded.length, 2);
  assert.deepEqual(forwarded.map(event => [event.threadId, event.turnId]), [[conversationId, first.runId], [conversationId, first.runId]]);
  assert.equal(forwarded[0].message.id, "claude_temporary-api_0");
  assert.equal(forwarded[0].message.complete, false);
  assert.equal(forwarded[1].message.id, "claude_temporary-frame_0");
  assert.equal(forwarded[1].message.outputId, forwarded[0].message.id);
  assert.equal(forwarded[1].message.complete, true);
  const observed = await f.provider.readConversation(f.context, { conversationId, persistent: true });
  assert.deepEqual(observed.messages.find(message => message.id === forwarded[1].message.id),
    { ...forwarded[1].message, requestMessageId: "" }); // No canonical Main request owns this native temporary frame.
  assert.equal(f.written.length, 0, "temporary steering stays out of main History");
  await f.provider.stopConversation(f.context, { conversationId, persistent: true });
});


test("Claude shared API access requires native verification and reports connection identity without inference", async (t) => {
  const f = await fixture(t);
  const native = await f.provider.assistantAccess(f.context);
  assert.equal(native.ownerOnly, true);
  assert.equal(native.available, true);
  assert.match(native.connectionIdentity, /^sha256:[a-f0-9]{64}$/);
  f.behavior.account.email = "different@example.test";
  assert.notEqual((await f.provider.assistantAccess(f.context)).connectionIdentity, native.connectionIdentity);
  for (const providerId of ["deepseek", "zai-coding-plan"]) {
    const root = path.join(f.providerOptions.systemRoot, "ai-connections", "codex", providerId);
    await mkdir(path.join(root, "auth", "codex"), { recursive: true });
    await writeKey(f, "codex", providerId, { apiKey: "private-key", claudeReady: false });
    await writeFile(path.join(root, "auth", "codex", "status.json"), JSON.stringify({ connected: true, generation: "fixture-generation" }));
    const context = { ...f.context, assistantSelection: { ...f.context.assistantSelection, modelProviderId: providerId } };
    const unchecked = await f.provider.assistantAccess(context);
    assert.equal(unchecked.available, false, "Codex key verification does not prove the Claude endpoint works");
    assert.equal(unchecked.ownerOnly, providerId !== "deepseek");
    const claudeRoot = path.join(f.providerOptions.systemRoot, "ai-connections", "claude", providerId);
    await mkdir(path.join(claudeRoot, "auth", "codex"), { recursive: true });
    await writeKey(f, "claude", providerId, { apiKey: "claude-private-key" });
    await writeFile(path.join(claudeRoot, "auth", "codex", "status.json"), JSON.stringify({ connected: true, generation: "fixture-generation" }));
    const verified = await f.provider.assistantAccess(context);
    assert.equal(verified.available, true);
    assert.equal(verified.connectionIdentity, `curated:claude:${providerId}:fixture-generation`);
    assert.doesNotMatch(JSON.stringify(verified), /private-key/);
    const catalog = await f.provider.capabilities(context, { modelProviderId: providerId });
    assert.equal(catalog.modelProviders.find(({ id }) => id === providerId).connected, true);
  }
  assert.equal(f.processes.length, 0, "access facts and external catalogues do not start an inference process");
});

test("Claude refreshes changed system instructions while preserving the native conversation", async (t) => {
  const f = await fixture(t);
  const context = { assistantSelection: f.context.assistantSelection, sessionId: "colleague_prompt",
    assistantScope: { id: "colleague_prompt", environment: {}, workdir: f.root, runtimeRoot: path.join(f.root, "colleague-runtime"),
      stableContext: "Original product instructions." } };
  f.behavior.afterSend = async (native) => native.options.onEvent({ type: "result", subtype: "success", result: "Done" });
  const { conversationId } = await f.provider.createConversation(context, { persistent: true });
  const send = (id) => f.provider.startConversationTurn(context, { conversationId, persistent: true, message: "Check projects", messageId: id });
  await send("first");
  await send("unchanged");
  assert.equal(f.processes.length, 1, "ordinary turns retain the same instruction installation");
  context.assistantScope.stableContext = "Current product instructions and updated tools.";
  await send("changed");
  assert.equal(f.processes.length, 2);
  assert.equal(f.processes[0].stopped, true);
  assert.equal(f.processes[1].options.sessionId, conversationId);
  assert.equal(f.processes[1].options.resume, true);
  assert.equal(f.processes[1].options.instructionArguments[1], context.assistantScope.stableContext);
  assert.equal(f.processes[1].lastInput.message, "Check projects", "instructions never enter user text");
  await send("unchanged-again");
  assert.equal(f.processes.length, 2);
});

test("a steer during work keeps the running instructions and the next idle turn installs changed ones", async (t) => {
  const f = await fixture(t);
  const context = { assistantSelection: f.context.assistantSelection, sessionId: "colleague_prompt_busy",
    assistantScope: { id: "colleague_prompt_busy", environment: {}, workdir: f.root, runtimeRoot: path.join(f.root, "colleague-runtime"),
      stableContext: "Current instructions." } };
  const { conversationId } = await f.provider.createConversation(context, { persistent: true });
  const first = await f.provider.startConversationTurn(context, { conversationId, persistent: true, message: "Start", messageId: "busy-first" });
  context.assistantScope.stableContext = "Changed instructions.";
  const steered = await f.provider.startConversationTurn(context, {
    conversationId, persistent: true, message: "Read first", messageId: "busy-steer", steer: true
  });
  assert.deepEqual([steered.ok, steered.runId], [true, first.runId]);
  assert.equal(f.processes.length, 1);
  assert.equal(f.processes[0].stopped, false, "the steer never restarts running work");
  assert.equal(f.processes[0].lastInput.message, "Read first");
  await f.processes[0].options.onEvent({ type: "result", subtype: "success", result: "Done" });
  await f.provider.startConversationTurn(context, { conversationId, persistent: true, message: "Next", messageId: "busy-next" });
  assert.equal(f.processes.length, 2, "the next idle turn installs the changed instructions");
  assert.equal(f.processes[1].options.instructionArguments[1], "Changed instructions.");
  await f.provider.stopConversation(context, { conversationId });
});

// A workspace's incident: a "Fix project setup" repair edits the project's Genesis
// files during its own turn, which changes the guidance Vibe64 composes for
// its chat. A message typed then must reach the running Claude, as in Main.
test("a temporary Claude repair chat accepts a mid-turn message after its repair changed the project guidance", async (t) => {
  const f = await fixture(t, { scopedConversations: true });
  f.context.routingConversationId = "repair-chat";
  const { conversationId } = await f.provider.createConversation(f.context, { persistent: true });
  const first = await f.provider.startConversationTurn(f.context, {
    conversationId, persistent: true, message: "Fix project setup.", messageId: "repair"
  });
  f.providerOptions.env.VIBE64_HOST_AGENT_GUIDANCE = "Guidance the repair changed during its own turn.";
  const midTurn = await f.provider.startConversationTurn(f.context, {
    conversationId, persistent: true, steer: true, message: "I thought the other AI ported racing fully", messageId: "midturn"
  });
  assert.deepEqual([midTurn.ok, midTurn.runId], [true, first.runId]);
  assert.equal(f.processes.length, 1);
  assert.equal(f.processes[0].stopped, false, "the message never restarts the running repair");
  assert.equal(f.processes[0].lastInput.message, `${PERSON_STEER_LABEL}\n\nI thought the other AI ported racing fully`);
  assert.doesNotMatch(f.processes[0].options.instructionArguments[1], /Guidance the repair changed/);
  await f.processes[0].options.onEvent({ type: "result", subtype: "success", result: "Done" });
  await f.provider.startConversationTurn(f.context, { conversationId, persistent: true, message: "Next", messageId: "next" });
  assert.equal(f.processes.length, 2, "the next idle turn installs the changed guidance");
  assert.match(f.processes[1].options.instructionArguments[1], /Guidance the repair changed during its own turn/);
  await f.provider.stopConversation(f.context, { conversationId, persistent: true });
});

test("retained scoped Claude conversations survive restart without touching a development session", async (t) => {
  const f = await fixture(t, { scopedConversations: true });
  const original = structuredClone(f.context.session);
  const context = { assistantSelection: f.context.assistantSelection, sessionId: "colleague_test",
    assistantScope: { id: "colleague_test", environment: {}, workdir: f.root, runtimeRoot: path.join(f.root, "colleague-runtime"),
      stableContext: "Operate only the supplied product actions." } };
  const { conversationId } = await f.provider.createConversation(context, { persistent: true });
  const stopped = [];
  const restored = scopedProvider({ ...f.providerOptions,
    stopExecution: async (id) => { stopped.push(id); return { scopeEmpty: true }; } });
  assert.equal((await restored.readConversation(context, { conversationId })).status, "completed");
  await restored.startConversationTurn(context, { conversationId, persistent: true, message: "Hello", messageId: "colleague-1" });
  await writeHistory(f, conversationId, [
    { type: "user", uuid: nativeMessageId("colleague-1"), message: { content: "Hello" } },
    { type: "assistant", uuid: "reply", message: { content: [{ type: "text", text: "Welcome back" }] } }
  ], f.root);
  const restarted = scopedProvider({ ...f.providerOptions,
    stopExecution: async (id) => { stopped.push(id); return { scopeEmpty: true }; } });
  const read = await restarted.readConversation(context, { conversationId, messageId: "colleague-1" });
  assert.equal(read.text, "Welcome back");
  assert.equal(read.admitted, true);
  assert.deepEqual(stopped, ["test-0"]);
  assert.equal(f.processes.length, 1, "Reading after restart does not resend the request");
  await assert.rejects(restarted.readConversation({ ...context, sessionId: "other_user", assistantScope: {
    ...context.assistantScope, id: "other_user"
  } }, { conversationId }), /unavailable/);
  await restarted.deleteConversation(context, { conversationId });
  await assert.rejects(restarted.readConversation(context, { conversationId }), /unavailable/);
  assert.deepEqual(f.context.session, original);
  await restored.closeProject();
});

test("scoped Claude helpers use the resolved model and can stop while main chat continues", async (t) => {
  const f = await boundMainFixture(t);
  await f.provider.sendMessage(f.context, { message: "Main task", messageId: "main-task" });
  const main = f.processes[0];
  const original = structuredClone(f.context.session);
  const context = { assistantSelection: f.context.assistantSelection, sessionId: "router_job",
    assistantScope: { id: "router_job", environment: {}, workdir: f.root, runtimeRoot: path.join(f.root, "helper-runtime"),
      stableContext: "Classify only the supplied text." } };
  const executionProfile = await f.provider.resolveExecutionProfile(context, { profileId: "helper", workloadId: "request_routing" });
  assert.equal(executionProfile.model, f.context.assistantSelection.modelId);
  assert.equal(executionProfile.thinking, context.assistantSelection.variantId);
  const { conversationId } = await f.provider.createConversation(context, { ephemeral: true, executionProfile });
  await f.provider.startConversationTurn(context, { conversationId, executionProfile, message: "Classify", messageId: "helper-turn" });
  const helper = f.processes.at(-1);
  assert.notEqual(helper, main);
  assert.equal(helper.options.toolFree, true);
  assert.equal(helper.options.model, executionProfile.model);
  assert.equal(helper.options.effort, context.assistantSelection.variantId);
  assert.equal(helper.options.instructionArguments[1], context.assistantScope.stableContext);
  assert.equal(helper.options.appendSystemPrompt, undefined);
  await f.provider.stopConversation(context, { conversationId });
  assert.equal(helper.stopped, true);
  assert.equal(main.stopped, false);
  await f.provider.deleteConversation(context, { conversationId });
  assert.deepEqual(f.context.session, original);
  const continued = await f.provider.sendMessage(f.context, { message: "Continue main", messageId: "main-steer", steer: true });
  assert.equal(continued.ok, true);
  assert.equal(main.lastInput.message, `${PERSON_STEER_LABEL}\n\nContinue main`);
});

test("Claude router reasoning does not consume the structured answer limit", async (t) => {
  const f = await fixture(t, { scopedConversations: true });
  const context = { assistantSelection: f.context.assistantSelection, sessionId: "router_output",
    assistantScope: { id: "router_output", environment: {}, workdir: f.root, runtimeRoot: path.join(f.root, "helper-runtime") } };
  const executionProfile = await f.provider.resolveExecutionProfile(context, { profileId: "helper", workloadId: "request_routing" });
  const { conversationId } = await f.provider.createConversation(context, { ephemeral: true, executionProfile });
  await f.provider.startConversationTurn(context, { conversationId, executionProfile, message: "Classify", messageId: "router-output" });
  const event = f.processes.at(-1).options.onEvent;
  const thinking = "Reasoning summary. ".repeat(Math.ceil(executionProfile.limits.maxOutputCharacters / 19) + 1);
  assert.ok(thinking.length > executionProfile.limits.maxOutputCharacters);
  await event({ type: "stream_event", event: { type: "message_start", message: { id: "router-answer" } } });
  await event({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } });
  await event({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { thinking } } });
  await event({ type: "assistant", message: { id: "router-answer", content: [{ type: "thinking", thinking }] } });
  const decision = { mode: "junior", reason: "explicit_implementation" };
  await event({ type: "result", subtype: "success", structured_output: decision });
  const result = await f.provider.waitForConversationTurn(context, { conversationId });
  assert.equal(result.status, "completed");
  assert.deepEqual(JSON.parse(result.text), decision);
  assert.equal(f.written.length, 0, "helper reasoning stays outside main chat");
  await f.provider.deleteConversation(context, { conversationId });
});

test("Claude helpers still reject oversized answer text and structured results", async (t) => {
  const f = await fixture(t, { scopedConversations: true });
  const context = { assistantSelection: f.context.assistantSelection, sessionId: "helper_limit",
    assistantScope: { id: "helper_limit", environment: {}, workdir: f.root, runtimeRoot: path.join(f.root, "helper-runtime") } };
  const executionProfile = await f.provider.resolveExecutionProfile(context, { profileId: "helper", workloadId: "request_routing" });
  const { conversationId } = await f.provider.createConversation(context, { ephemeral: true, executionProfile });
  await f.provider.startConversationTurn(context, { conversationId, executionProfile, message: "Classify", messageId: "helper-limit" });
  const event = f.processes.at(-1).options.onEvent;
  const oversized = "x".repeat(executionProfile.limits.maxOutputCharacters + 1);
  await event({ type: "stream_event", event: { type: "message_start", message: { id: "oversized-answer" } } });
  await event({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  await assert.rejects(event({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { text: oversized } } }), /output exceeded/u);
  await assert.rejects(event({ type: "assistant", message: { id: "oversized-answer", content: [{ type: "text", text: oversized }] } }), /output exceeded/u);
  await assert.rejects(event({ type: "result", subtype: "success", structured_output: { mode: oversized } }), /output exceeded/u);
  await f.provider.deleteConversation(context, { conversationId });
});

test("Claude changes provider controls before model and keeps the native conversation", async (t) => {
  const f = await fixture(t);
  const home = path.join(f.providerOptions.systemRoot, "ai-connections", "claude", "deepseek");
  await mkdir(path.join(home, "auth", "codex"), { recursive: true });
  await writeKey(f, "claude", "deepseek", { apiKey: "fixture-deepseek-secret" });
  await writeFile(path.join(home, "auth", "codex", "status.json"), JSON.stringify({ connected: true, generation: "fixture-controls" }));
  const first = await f.provider.sendMessage(f.context, { message: "Plan this", messageId: "plan" });
  const native = f.processes[0];
  await native.options.onEvent({ type: "result", subtype: "success", result: "Agreed." });
  f.context.assistantSelection = { ...f.context.assistantSelection, modelProviderId: "deepseek", modelId: "deepseek-flash" };
  const second = await f.provider.sendMessage(f.context, { message: "Implement it", messageId: "code" });
  assert.equal(second.thread.id, first.thread.id);
  assert.equal(f.processes.length, 1);
  assert.deepEqual(native.requests.slice(-2).map(({ subtype }) => subtype), ["apply_flag_settings", "set_model"]);
  const flags = native.requests.at(-2).settings;
  assert.equal(flags.includeGitInstructions, false, "provider changes preserve the host Git workflow");
  assert.equal(flags.env.ANTHROPIC_BASE_URL, "https://api.deepseek.com/anthropic");
  assert.equal(flags.env.ANTHROPIC_AUTH_TOKEN, "fixture-deepseek-secret");
  assert.equal(flags.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, "deepseek-flash");
  assert.equal(flags.env.ANTHROPIC_DEFAULT_SONNET_MODEL, "deepseek-flash[1m]");
  assert.equal(flags.env.CLAUDE_CODE_SUBAGENT_MODEL, "deepseek-flash");
  assert.equal(flags.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "786432");
  assert.equal(native.requests.at(-1).model, "deepseek-flash[1m]");
  assert.ok(flags.hooks.PreToolUse.length);
  assert.deepEqual(flags.fallbackModel, []);
  assert.ok(!JSON.stringify(native.options.env).includes("fixture-deepseek-secret"));
  await native.options.onEvent({ type: "result", subtype: "success", result: "Implemented." });
  f.context.assistantSelection = { ...f.context.assistantSelection, modelProviderId: "anthropic", modelId: "sonnet" };
  await f.provider.sendMessage(f.context, { message: "Review it", messageId: "review" });
  assert.equal(native.requests.at(-2).settings.env.ANTHROPIC_AUTH_TOKEN, "");
  assert.equal(native.requests.at(-2).settings.env.ANTHROPIC_BASE_URL, "https://api.anthropic.com");
  assert.equal(native.requests.at(-2).settings.env.ANTHROPIC_DEFAULT_SONNET_MODEL, "");
  assert.equal(native.requests.at(-2).settings.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "");
  assert.equal(native.requests.at(-2).settings.env.CLAUDE_CODE_SUBAGENT_MODEL, "");
  assert.equal(f.processes.length, 1);
});


test("Claude-only keys work in the catalogue, access check, chat and native terminal", async (t) => {
  const f = await fixture(t);
  const root = path.join(f.providerOptions.systemRoot, "ai-connections", "claude", "deepseek");
  await mkdir(path.join(root, "auth", "codex"), { recursive: true });
  await writeKey(f, "claude", "deepseek", { apiKey: "claude-only-key" });
  await writeFile(path.join(root, "auth", "codex", "status.json"), JSON.stringify({ connected: true, generation: "test" }));
  f.context.assistantSelection = { ...f.context.assistantSelection, modelProviderId: "deepseek", modelId: "deepseek-flash" };
  const access = await f.provider.assistantAccess(f.context);
  assert.equal(access.available, true);
  assert.equal(access.ownerOnly, false);
  const catalog = await f.provider.capabilities(f.context, { configuredOnly: true });
  assert.equal(catalog.modelProviders.find(({ id }) => id === "deepseek").connected, true);
  await f.provider.sendMessage(f.context, { message: "Hello", messageId: "hello" });
  const native = f.processes.at(-1);
  assert.equal(native.requests.at(-1).model, "deepseek-flash[1m]");
  await native.options.onEvent({ type: "result", subtype: "success", result: "Done" });
  await f.provider.closeProject();
  let request;
  const terminalProvider = createClaudeSessionAgentProvider({ ...f.providerOptions,
    commandRunner: async input => { request = input; return { ok: true }; }
  });
  const claudeSettings = path.join(f.providerOptions.env.CLAUDE_CONFIG_DIR, ".claude.json");
  await mkdir(path.dirname(claudeSettings), { recursive: true });
  await writeFile(claudeSettings, JSON.stringify({ oauthAccount: { emailAddress: "fixture@example.test" } }));
  await terminalProvider.startTerminal(f.context);
  // A headless-only account must open the conversation, not first-run setup,
  // folder trust or the bypass-mode warning.
  const written = JSON.parse(await readFile(claudeSettings, "utf8"));
  assert.deepEqual(written.oauthAccount, { emailAddress: "fixture@example.test" });
  assert.equal(written.hasCompletedOnboarding, true);
  assert.equal(written.projects[path.resolve(f.context.session.metadata.source_path)].hasTrustDialogAccepted, true);
  const settingsArgument = request.args[request.args.indexOf("--settings") + 1];
  assert.equal(JSON.parse(settingsArgument).skipDangerousModePermissionPrompt, true);
  assert.equal(JSON.parse(settingsArgument).permissions, undefined, "the person's own terminal keeps ScheduleWakeup for /loop");
  assert.equal(request.mode, "pty");
  assert.equal(request.args[request.args.indexOf("--model") + 1], "deepseek-flash[1m]");
  assert.equal(request.baseEnv.ANTHROPIC_AUTH_TOKEN, "claude-only-key");
  assert.equal(request.baseEnv.CLAUDE_CODE_AUTO_COMPACT_WINDOW, "786432");
  assert.equal(request.baseEnv.DISABLE_AUTOUPDATER, "1");
  assert.doesNotMatch(request.args.join(" "), /claude-only-key/u);
});

test("Claude does not send when a provider-settings acknowledgement fails", async (t) => {
  const f = await fixture(t);
  await f.provider.sendMessage(f.context, { message: "First", messageId: "first" });
  const native = f.processes[0];
  await native.options.onEvent({ type: "result", subtype: "success", result: "Done." });
  native.client.request = async () => { throw new Error("Settings rejected"); };
  f.context.assistantSelection = { ...f.context.assistantSelection, variantId: "low" };
  await assert.rejects(f.provider.sendMessage(f.context, { message: "Second", messageId: "second" }), /Settings rejected/);
  assert.equal(native.lastInput.messageId, nativeMessageId("first"));
  assert.equal(native.stopped, true);
});

test("scoped Claude helper cleanup recovers the captured managed process after restart", async (t) => {
  const f = await fixture(t);
  let captured;
  const provider = scopedProvider({ ...f.providerOptions, async createProcess(options) {
    const native = await f.providerOptions.createProcess(options);
    await options.onStarted?.(native.executionId);
    return native;
  } });
  const context = { assistantSelection: f.context.assistantSelection, sessionId: "router_cleanup",
    assistantScope: { id: "router_cleanup", environment: {}, workdir: path.join(f.root, "work"), runtimeRoot: path.join(f.root, "runtime"),
      stableContext: "Classify only the supplied text." },
    async onEvent(event) { if (event.type === "helper-execution") captured = event; } };
  const executionProfile = await provider.resolveExecutionProfile(context, { profileId: "helper", workloadId: "request_routing" });
  const created = await provider.createConversation(context, { ephemeral: true, executionProfile });
  await provider.startConversationTurn(context, { conversationId: created.conversationId, executionProfile, message: "Classify", messageId: "helper-turn" });
  assert.equal(captured.conversationId, created.conversationId);
  assert.equal(captured.executionId, f.processes.at(-1).executionId);
  const stopped = [];
  let confirmStop = false;
  const restarted = scopedProvider({ ...f.providerOptions, async stopExecution(id) {
    stopped.push(id);
    return { scopeEmpty: confirmStop };
  } });
  const input = { conversationId: captured.conversationId, cleanupExecutionId: captured.executionId };
  await assert.rejects(restarted.deleteConversation(context, input), /exit has not been confirmed/);
  confirmStop = true;
  assert.equal((await restarted.deleteConversation(context, input)).deleted, true);
  assert.deepEqual(stopped, [captured.executionId, captured.executionId]);
  assert.equal(f.context.session.metadata[`claude_conversation_${captured.conversationId}`], undefined);
});

async function boundMainFixture(t, { configureProcess, runtimeFactory, actions, toolPolicy } = {}) {
  let removeFixture;
  const f = await fixture({ after(callback) { removeFixture = callback; } });
  let store;
  if (runtimeFactory) {
    f.context.runtime = await runtimeFactory(f);
    store = f.context.runtime.store;
    f.context.session = await store.readSession(f.context.sessionId);
  } else {
    store = createVibe64SessionStore({ projectContextRoot: f.root, projectRuntimeRoot: path.join(f.root, "runtime") });
    await store.createSession({ sessionId: "test", runtimeKind: "genesis" });
    for (const [key, value] of Object.entries(f.context.session.metadata)) await store.writeMetadataValue("test", key, value);
    f.context.runtime.store = store;
    f.context.runtime.getSession = id => store.readSession(id);
    f.context.runtime.getSessionWithoutSource = f.context.runtime.getSession;
    f.context.session = await store.readSession("test");
  }
  let provider;
  const conversations = createConversationRuntime({ ...(actions ? { actions, toolPolicy } : {}),
    authorize: ({ context, conversationId }) => context.sessionId === conversationId,
    host: { env: fixtureEnv(), nativeTools: true, conversation: ({ id, context, input, options, operation }) => operation === "interruptDetachedConversation" || operation === "deleteDetachedConversation"
      ? prepareSessionDetachedConversationCleanup(provider, id, context, input,
        operation === "interruptDetachedConversation" ? "interruptDetachedChatTurn" : "deleteDetachedChatThread") : operation === "inspectTemporaryActivity"
      ? prepareSessionConversationActivity(provider, id, context) : operation === "generateRenewalHandover" || operation === "seedRenewalHandover"
      ? prepareSessionConversationRenewal(provider, id, context, input) : operation === "reconcileSessions"
      ? prepareConversationReconciliation(provider, context, input, options) : operation === "closeProject"
      ? prepareProjectConversationCleanup(provider, context, input) : operation === "invalidateRuntimes" || operation === "beginShutdown"
      ? prepareConversationRuntimeInvalidation(provider, context, input) : operation === "create"
      ? prepareSessionConversationCreation(provider, id, context, input) : operation === "ensure"
      ? prepareSessionConversationReadiness(provider, id, context) : operation === "updateSettings"
      ? prepareSessionConversationSettings(provider, id, context) : operation === "dispose"
      ? prepareSessionConversationDisposal(provider, id, context, input) : createSessionConversationBinding(provider, id, {
      ...context, prepareInput: (input, current) => current.prepareInput ? current.prepareInput(input) : input
    }) }
  });
  const publications = [];
  provider = createClaudeSessionAgentProvider({ ...f.providerOptions, conversationRuntime: conversations,
    ...(configureProcess ? { createProcess: async options => {
      const native = await f.providerOptions.createProcess(options);
      configureProcess(native);
      return native;
    } } : {}),
    publishSessionChanged: async (_id, event) => publications.push(event),
    publishConversation: event => conversations.publishNative(event)
  });
  t.after(async () => {
    try { await conversations.close(); await provider.closeProject(); }
    finally { await removeFixture(); }
  });
  return { ...f, provider, store, conversations, publications,
    open: (representation = "canonical", context = f.context) => conversations.open({ id: f.context.sessionId, context, representation }) };
}

test("main Claude binds the actual provider once and adopts its original receipt, stream and steering", async t => {
  const f = await boundMainFixture(t);
  const canonical = await f.open();
  assert.equal((await f.store.readSession("test")).metadata.claude_conversation_id, undefined, "open is inert");
  assert.equal(f.processes.length, 0);
  const state = await f.provider.sessionState(f.context);
  assert.ok(state.thread.id);
  assert.equal(f.processes.length, 0, "the original explicit state read selects identity without starting a process");
  const events = [];
  const receiptsBeforeAdmission = [];
  canonical.subscribe(event => {
    events.push(event);
    if (event.type === "accepted") receiptsBeforeAdmission.push(f.publications.some(publication =>
      publication.reason === "claude-stream-message-delivered" &&
      publication.payload.conversationLogPatch.turn.messages.some(message => message.messageId === event.messageId)));
  });
  let callbackThread;
  const first = await f.provider.sendMessage({ ...f.context, vibe64User: { username: "first", role: "owner" } }, {
    message: "First", messageId: "bound-first", onPromptSending({ threadId }) { callbackThread = threadId; }
  });
  assert.equal(first.delivered, true);
  assert.equal(callbackThread, state.thread.id);
  assert.equal(first.conversationTurn.messages[0].messageId, "bound-first");
  // Ordinary steering must not reinstall refreshed project guidance mid-turn.
  f.providerOptions.env.VIBE64_HOST_AGENT_GUIDANCE = "Updated host guidance for the next idle turn.";
  const second = await f.provider.sendMessage({ ...f.context, vibe64User: { username: "second", role: "owner" } }, {
    message: "Guide", messageId: "bound-second"
  });
  assert.equal(second.deliveryMode, "steer");
  assert.equal(f.processes.length, 1);
  const receive = f.processes[0].options.onEvent;
  await receive({ type: "stream_event", event: { type: "message_start", message: { id: "bound-answer" } } });
  await receive({ type: "stream_event", event: { type: "content_block_start", index: 0,
    content_block: { type: "text", text: "" } } });
  await receive({ type: "stream_event", event: { type: "content_block_delta", index: 0,
    delta: { type: "text_delta", text: "Done" } } });
  assert.ok(events.some(event => event.type === "message" && event.text === "Done"), "the original live stream reaches the common subscriber before completion");
  await receive({ type: "assistant", message: { id: "bound-answer", content: [{ type: "text", text: "Done" }] } });
  await receive({ type: "result", subtype: "success", result: "Done", uuid: "bound-result" });
  await canonical.wait();
  const turns = await f.store.readConversationLog("test");
  assert.deepEqual(turns.flatMap(turn => turn.messages).filter(message => message.role === "user").map(message => message.messageId),
    ["bound-first", "bound-second"]);
  assert.equal(turns[0].metadata.actorId, "first");
  assert.equal(turns[1].metadata.actorId, "second", "steering uses this command's actor, not the opening context");
  assert.equal(turns.flatMap(turn => turn.messages).filter(message => message.role === "assistant").length, 1);
  assert.deepEqual(events.filter(event => event.type === "accepted").map(event => event.messageId), ["bound-first", "bound-second"]);
  assert.deepEqual(receiptsBeforeAdmission, [true, true]);
  assert.ok(events.some(event => event.type === "message" && event.text === "Done"));
  const patches = events.filter(event => event.type === "transcript").map(event => event.patch);
  assert.deepEqual(patches.find(patch => patch.turn.messages.some(message => message.messageId === "bound-first")),
    { type: "upsert-turn", turn: first.conversationTurn });
  assert.deepEqual(patches.find(patch => patch.turn.messages.some(message => message.messageId === "bound-second")),
    { type: "upsert-turn", turn: second.conversationTurn });
  const finalTurn = turns.find(turn => turn.messages.some(message => message.role === "assistant" && message.text === "Done"));
  assert.deepEqual(patches.findLast(patch => patch.turn.turnId === finalTurn.turnId),
    { type: "upsert-turn", turn: finalTurn }, "completion publishes the original saved row with its unchanged grouping");
  assert.doesNotMatch(JSON.stringify(events), /"(?:nativeResult|session)"\s*:/u);
  assert.equal((await f.provider.sendMessage(f.context, { message: "First", messageId: "bound-first" })).duplicate, true);
  const metadata = (await f.store.readSession("test")).metadata;
  assert.equal(metadata.runtime, undefined);
  assert.equal(JSON.parse(metadata.assistant_changeover).engines.claude.pending, undefined);
  assert.equal(turns.some(turn => turn.metadata.runtime), false, "original rows receive no common runtime annotation");
  assert.equal(events.some(event => Object.hasOwn(event, "nativeResult") || Object.hasOwn(event, "session")), false);
  await f.provider.sendMessage(f.context, { message: "Next idle turn", messageId: "bound-third" });
  assert.equal(f.processes.length, 2, "idle admission installs the deferred guidance");
  assert.equal(f.processes[0].stopped, true);
  assert.equal(f.processes[1].options.sessionId, f.processes[0].options.sessionId);
  assert.match(f.processes[1].options.instructionArguments[1], /Updated host guidance for the next idle turn/);
});

test("main Claude renders its Genesis guidance again only when the session's source changed since the last render", async t => {
  const f = await boundMainFixture(t);
  const canonical = await f.open();
  const workdir = f.context.session.metadata.source_path;
  const recorded = recordChildProcessStarts();
  t.after(() => recorded.stop());
  // Each Genesis render lists the project's tracked and untracked files once, through Genesis's own hardened Git.
  const renders = () => recorded.starts.filter(({ args }) => args.includes("core.hooksPath=/dev/null") &&
    args.includes("ls-files") && args.includes("--cached")).length;
  async function answer(index) {
    const receive = f.processes.at(-1).options.onEvent;
    await receive({ type: "assistant", message: { id: `settled-answer-${index}`, content: [{ type: "text", text: "Done" }] } });
    await receive({ type: "result", subtype: "success", result: "Done", uuid: `settled-result-${index}` });
    await canonical.wait();
  }
  await f.provider.sendMessage(f.context, { message: "First", messageId: "settled-first" });
  assert.equal(renders(), 1);
  assert.match(f.processes[0].options.instructionArguments[1], /Project opening state: new\./u);
  await answer(1);
  await f.provider.sendMessage(f.context, { message: "Second", messageId: "settled-second" });
  assert.equal(renders(), 1, "an idle message over an unchanged source takes the guidance the last render gave");
  // The turn adds the project's first source file: its end renders the guidance the next idle message needs.
  await writeFile(path.join(workdir, "app.js"), "console.log('app');\n");
  await answer(2);
  await eventually(() => renders() === 2, "the turn's end renders the changed source's guidance");
  await f.provider.sendMessage(f.context, { message: "Third", messageId: "settled-third" });
  assert.equal(renders(), 2, "the next idle message takes the guidance its turn's end rendered");
  assert.equal(f.processes.length, 2, "the changed guidance restarts Claude at the next idle message");
  assert.match(f.processes[1].options.instructionArguments[1], /Project opening state: adoption\./u);
  await answer(3);
  // A change made between turns, with no turn ending after it, reaches the next idle message all the same.
  await rm(path.join(workdir, "app.js"));
  await f.provider.sendMessage(f.context, { message: "Fourth", messageId: "settled-fourth" });
  assert.equal(renders(), 3);
  assert.equal(f.processes.length, 3);
  assert.match(f.processes[2].options.instructionArguments[1], /Project opening state: new\./u);
});

test("main Claude preserves a native-only duplicate without inventing a canonical authored receipt", async t => {
  const f = await boundMainFixture(t);
  const ready = await f.provider.ensureSession(f.context);
  await writeHistory(f, ready.thread.id, [{ type: "user", uuid: nativeMessageId("native-only"), message: { content: "Accepted" } }]);
  const canonical = await f.open();
  const events = [];
  canonical.subscribe(event => events.push(event));
  const result = await f.provider.sendMessage(f.context, { message: "Accepted", messageId: "native-only" });
  // This original assertion covers the provider's native value, without the
  // manager's separate application-routing attribution.
  for (const key of ["engineId", "providerId", "sessionId", "transportId"]) delete result[key];
  assert.deepEqual(result, { ok: true, delivered: true, duplicate: true, thread: { id: ready.thread.id }, turn: null });
  await canonical.wait();
  assert.equal(f.processes.length, 0);
  assert.deepEqual(await f.store.readConversationLog("test"), []);
  await assert.rejects(canonical.send({ text: "Accepted", messageId: "native-only" }), { code: "conversation_receipt_unavailable" });
  await canonical.wait();
  assert.equal(events.some(event => event.type === "accepted"), false);
  assert.equal((await canonical.read()).status, "ready");
  assert.equal((await canonical.read()).error, "");
  assert.equal((await f.store.readSession("test")).metadata.runtime, undefined);
  await assert.rejects(canonical.updateGoal({ action: "set", expectedSegmentId: `claude:${ready.thread.id}`,
    objective: "Accepted", messageId: "native-only" }), { code: "conversation_receipt_unavailable" });
  await canonical.wait();
  assert.deepEqual(await canonical.inspectDelivery({ messageId: "native-only" }), { status: "accepted", messageId: "native-only", duplicate: true });
  assert.equal(f.processes.length, 0, "checking a native-only goal UUID never submits another command");
  assert.deepEqual(await f.store.readConversationLog("test"), []);
  assert.equal(events.some(event => event.type === "accepted"), false);
  assert.equal((await canonical.read()).status, "ready");
});

test("main Claude raw goals retain original commands and stale identities", async t => {
  const f = await boundMainFixture(t);
  const canonical = await f.open();
  assert.equal(f.processes.length, 0);
  assert.equal((await f.store.readSession("test")).metadata.claude_conversation_id, undefined);
  let timestamp = Date.now();
  f.behavior.afterSend = async (native, message) => {
    const condition = message.slice(6);
    await writeHistory(f, native.options.sessionId, nativeGoalFrames(native, condition, timestamp++));
    if (condition === "clear") await native.options.onEvent({ type: "result", subtype: "success", local_command: "goal", user_message_uuid: native.lastInput.messageId, result: "" });
  };
  const started = await f.provider.updateGoal(f.context, { action: "set", objective: "Tests pass" });
  assert.equal(started.status, "available");
  assert.equal(started.goal.status, "active");
  assert.equal(f.processes[0].lastInput.message, "/goal Tests pass");
  const expected = { threadId: started.threadId, objective: started.goal.objective, createdAt: started.goal.createdAt };
  await assert.rejects(f.provider.updateGoal(f.context, { ...expected, action: "pause", createdAt: -1 }), /goal changed/u);
  const paused = await f.provider.updateGoal(f.context, { ...expected, action: "pause" });
  assert.equal(paused.goal.status, "paused");
  assert.equal(f.processes[0].stopped, true);
  const resumed = await f.provider.updateGoal(f.context, { ...expected, action: "resume" });
  assert.equal(resumed.goal.status, "active");
  assert.equal(f.processes[1].options.resume, true);
  const cancelled = await f.provider.updateGoal(f.context, { action: "cancel", threadId: resumed.threadId,
    objective: resumed.goal.objective, createdAt: resumed.goal.createdAt });
  assert.equal(cancelled.goal, null);
  assert.equal(f.processes.at(-1).lastInput.message, "/goal clear");
  assert.equal((await canonical.read()).capabilities.goals, true);
  assert.equal((await canonical.read()).capabilities.goalCommands.set.delivery, "message");
  assert.equal((await f.store.readSession("test")).metadata.runtime, undefined);
  assert.equal((await f.store.readConversationLog("test")).some(turn => turn.metadata.runtime), false);
});

test("main Claude accepts a goal while its canonical conversation is working", async t => {
  const f = await boundMainFixture(t);
  const canonical = await f.open();
  const goalWritten = Promise.withResolvers();
  f.behavior.afterSend = async (native, message) => {
    if (!message.startsWith("/goal ")) return;
    await writeHistory(f, native.options.sessionId, nativeGoalFrames(native, message.slice(6)));
    goalWritten.resolve();
  };
  await canonical.send({ messageId: "before-goal", text: "Keep working" });
  const { segmentId } = await canonical.read();
  assert.equal(await canonical.readGoal(), null);
  const result = await canonical.updateGoal({ action: "set", expectedSegmentId: segmentId,
    objective: "Finish the work", messageId: "busy-goal" });
  assert.equal(result.status, "accepted");
  assert.equal(f.processes.length, 1);
  assert.equal(f.processes[0].stopped, false);
  assert.equal(f.processes[0].lastInput.message, "/goal Finish the work");
  await goalWritten.promise;
  assert.equal((await canonical.readGoal()).objective, "Finish the work");
  assert.equal((await canonical.readGoal()).status, "active");
});

test("main Claude canonical goals adopt original receipts and keep literal commands outside chat changeover", async t => {
  const f = await boundMainFixture(t);
  const canonical = await f.open();
  const events = [];
  canonical.subscribe(event => events.push(event));
  const sent = [];
  let timestamp = Date.now();
  let goalWritten = Promise.withResolvers();
  f.behavior.afterSend = async (native, message) => {
    sent.push(message);
    if (message.startsWith("/goal ")) {
      const condition = message.slice(6);
      await writeHistory(f, native.options.sessionId, nativeGoalFrames(native, condition, timestamp++));
      goalWritten.resolve();
      if (condition !== "clear") return;
    }
    await native.options.onEvent({ type: "result", subtype: "success", result: "",
      ...(message === "/goal clear" ? { local_command: "goal", user_message_uuid: native.lastInput.messageId } : {}) });
  };
  const first = await canonical.updateGoal({ action: "set", expectedSegmentId: null,
    objective: "Tests pass", messageId: "first-goal" });
  assert.equal(first.status, "accepted");
  assert.equal(first.messageId, "first-goal");
  const metadata = (await f.store.readSession("test")).metadata;
  const segmentId = `claude:${metadata.claude_conversation_id}`;
  assert.ok(metadata.claude_conversation_id, "the original goal read selects the first native identity");
  assert.equal(metadata.assistant_changeover, undefined, "a goal does not create a chat delivery cursor");
  assert.equal(metadata.runtime, undefined);
  const firstRow = (await f.store.readConversationLog("test")).find(turn => turn.turnId === first.turnId);
  assert.equal(firstRow.user.messageId, "first-goal");
  assert.equal(firstRow.user.text, "/goal Tests pass");
  assert.equal(firstRow.metadata.runtime, undefined);
  assert.equal(firstRow.user.goal, undefined, "the original authored row has no fabricated goal descriptor");
  await goalWritten.promise;
  let goal = await canonical.readGoal();
  assert.equal(goal.status, "active");
  await assert.rejects(canonical.updateGoal({ action: "pause", expectedSegmentId: segmentId, expectedGoalId: "stale" }), /goal changed/u);
  assert.equal((await canonical.updateGoal({ action: "pause", expectedSegmentId: segmentId, expectedGoalId: goal.id })).status, "paused");
  goalWritten = Promise.withResolvers();
  const resumed = await canonical.updateGoal({ action: "resume", expectedSegmentId: segmentId,
    expectedGoalId: goal.id, messageId: "resume-goal" });
  assert.equal(resumed.status, "accepted");
  await goalWritten.promise;
  goal = await canonical.readGoal();
  const cleared = await canonical.updateGoal({ action: "cancel", expectedSegmentId: segmentId,
    expectedGoalId: goal.id, messageId: "clear-goal" });
  assert.equal(cleared.status, "accepted");
  await canonical.wait();
  assert.equal(await canonical.readGoal(), null);
  assert.deepEqual(sent, ["/goal Tests pass", "/goal clear", "/goal Tests pass", "/goal clear"]);

  await f.provider.sendMessage(f.context, { message: "Ordinary chat", messageId: "chat-before-goal" });
  await canonical.wait();
  await f.store.writeConversationAssistantMessage("test", { messageId: "late-context", text: "A later result for the chat cursor." });
  const cursor = (await f.store.readSession("test")).metadata.assistant_changeover;
  assert.ok(cursor);
  goalWritten = Promise.withResolvers();
  const next = await canonical.updateGoal({ action: "set", expectedSegmentId: segmentId,
    objective: "Follow up", messageId: "after-chat-goal" });
  assert.equal(next.status, "accepted");
  await goalWritten.promise;
  assert.equal(sent.at(-1), "/goal Follow up", "prior chat history is never rendered into a native goal command");
  assert.equal((await f.store.readSession("test")).metadata.assistant_changeover, cursor);
  const beforeDuplicate = sent.length;
  const duplicate = await canonical.updateGoal({ action: "set", expectedSegmentId: segmentId,
    objective: "An altered retry cannot replace the admitted UUID", messageId: "after-chat-goal" });
  assert.deepEqual(duplicate, { status: "accepted", messageId: "after-chat-goal", turnId: next.turnId, origin: "user", duplicate: true });
  assert.equal(sent.length, beforeDuplicate);
  assert.equal((await canonical.readGoal()).objective, "Follow up");
  const rows = await f.store.readConversationLog("test");
  assert.equal(rows.flatMap(turn => turn.messages).filter(message => message.messageId === "after-chat-goal").length, 1);
  assert.equal(rows.some(turn => turn.metadata.runtime), false);
  assert.deepEqual(events.filter(event => event.type === "accepted").map(event => event.messageId),
    ["first-goal", "resume-goal", "clear-goal", "chat-before-goal", "after-chat-goal"]);
  assert.doesNotMatch(JSON.stringify(events), /"(?:nativeResult|session)"\s*:/u);
});

test("main Claude common close retains unconfirmed ownership and replacement uses the same broad cleanup", async t => {
  const f = await boundMainFixture(t);
  const native = await f.open("native");
  const sent = await f.provider.sendMessage(f.context, { message: "Work", messageId: "before-replace" });
  const temporary = await f.provider.createConversation(f.context);
  await f.provider.startConversationTurn(f.context, { conversationId: temporary.conversationId, message: "Temporary", messageId: "temporary-work" });
  f.processes[0].stopAllowed = false;
  await assert.rejects(native.dispose(f.context), /exit has not been confirmed/u);
  assert.equal(f.processes[1].stopped, true, "one unconfirmed stop does not keep the temporary process running");
  assert.equal((await f.provider.sessionState(f.context)).turn.active, true);
  assert.ok(JSON.parse((await f.store.readSession("test")).metadata[`claude_conversation_${sent.thread.id}`]).executionId);
  f.processes[0].stopAllowed = true;
  let closed;
  await assert.doesNotReject(async () => { closed = await native.dispose(f.context); }, "Close retries native cleanup");
  assert.equal(closed.ok, true);
  assert.equal(closed.processExitProofs.length, 1, "the retry proves the process still running");
  assert.equal(f.processes.every(process => process.stopped), true);
  const reopened = await f.open("native");
  const replacement = await reopened.replace({ operationId: "replace-claude", expectedSegmentId: `claude:${sent.thread.id}`,
    reason: "renewal", briefing: "Continue the original work." });
  assert.equal(replacement.replacement.status, "ready");
  assert.equal(f.processes.length, 2, "replacement does not start its successor");
  f.context.session = await f.store.readSession("test");
  const successor = await f.provider.sendMessage(f.context, { message: "Continue", messageId: "after-replace" });
  assert.notEqual(successor.thread.id, sent.thread.id);
  assert.match(f.processes.at(-1).lastInput.message, /Continue the original work/u);
  await f.provider.interruptTurn(f.context);
  const metadata = (await f.store.readSession("test")).metadata;
  assert.equal(JSON.parse(metadata.assistant_changeover).replacement.successorConversationId, successor.thread.id);
  assert.equal(metadata.runtime, undefined);
  assert.deepEqual((await f.store.readConversationLog("test")).flatMap(turn => turn.messages)
    .filter(message => message.role === "user").map(message => message.messageId), ["before-replace", "after-replace"]);
});

for (const zap of [true, false]) test(`after ${zap ? "a zap" : "an ordinary replacement"} Claude's first message carries the handover ${zap ? "and none" : "and the recent messages"} of the earlier chat`, async t => {
  const f = await boundMainFixture(t);
  await f.store.writeConversationUserMessage("test", { messageId: "earlier-user", text: "Earlier question" });
  await f.store.writeConversationAssistantMessage("test", { messageId: "earlier-answer", text: "Earlier answer" });
  const sent = await f.provider.sendMessage(f.context, { message: "Work", messageId: "before-replace" });
  await f.provider.interruptTurn(f.context);
  const handover = zap ? zapHandover() : "Continue the original work.";
  await (await f.open("native")).replace({ operationId: "replace-claude", expectedSegmentId: `claude:${sent.thread.id}`,
    reason: "renewal", briefing: handover });
  f.context.session = await f.store.readSession("test");
  assert.equal((await (await f.open()).read()).status, "ready", "the composer can send the message that carries the handover");
  await f.provider.sendMessage(f.context, { message: "Continue", messageId: "after-replace" });
  const prompt = f.processes.at(-1).lastInput.message;
  assert.ok(prompt.includes(JSON.stringify({ handover })));
  const history = JSON.parse(prompt.split("\n").find(line => line.startsWith('{"messages":[')));
  const texts = history.messages.map(message => message.text);
  assert.deepEqual(zap ? texts : texts.slice(0, 3), zap ? [] : ["Earlier question", "Earlier answer", "Work"]);
  for (const text of ["Earlier question", "Earlier answer"]) assert.equal(prompt.includes(text), !zap);
});

test("main Claude Stop remains available while the original goal acknowledgement is pending", async t => {
  const sent = Promise.withResolvers();
  const inputs = [];
  const f = await boundMainFixture(t, { configureProcess(native) {
    native.client.send = async (message, input) => {
      native.lastInput = { message, ...input };
      inputs.push(native.lastInput);
      sent.resolve(native);
      // Leave the original turn owner's admission pending: neither a user
      // echo nor a queued command acknowledgement has arrived.
    };
  } });
  const canonical = await f.open();
  const events = [];
  canonical.subscribe(event => events.push(event));
  let goalSettled = false;
  const pendingGoal = f.provider.updateGoal(f.context, { action: "set", objective: "Tests pass" });
  const goalResult = pendingGoal.then(value => {
    goalSettled = true;
    return { value };
  }, error => {
    goalSettled = true;
    return { error };
  });
  const native = await sent.promise;
  assert.equal(goalSettled, false);
  assert.deepEqual(inputs.map(input => input.message), ["/goal Tests pass"]);
  assert.deepEqual(await f.store.readConversationLog("test"), []);
  let stopDeadline;
  let stopped;
  try {
    stopped = await Promise.race([
      f.provider.interruptTurn(f.context),
      new Promise((_, reject) => {
        stopDeadline = setTimeout(() => reject(new Error("Stop waited for the pending native goal acknowledgement.")), 2000);
      })
    ]);
  } finally { clearTimeout(stopDeadline); }
  assert.equal(stopped.interrupted, true);
  assert.equal(stopped.thread.id, native.options.sessionId);
  // Stop ends the turn as Esc does and keeps the process: it withdraws the goal Claude has not
  // begun, so Claude never runs it, and interrupts once, without a goal acknowledgement.
  assert.deepEqual([native.interrupts, native.stopped], [1, false], "the Stop is confirmed without a goal acknowledgement");
  assert.deepEqual(native.requests.filter(request => request.subtype === "cancel_async_message").map(request => request.message_uuid),
    [inputs[0].messageId], "Stop withdraws the unacknowledged goal input");
  const result = await goalResult;
  assert.equal(result.value, undefined);
  assert.equal(result.error?.code, "assistant_claude_turn_failed");
  assert.equal(result.error?.message, "Claude's turn was stopped before it acknowledged the prompt.");
  assert.equal(inputs.length, 1, "Stop never resends or replaces the original goal message");
  const metadata = (await f.store.readSession("test")).metadata;
  assert.equal(JSON.parse(metadata[`claude_conversation_${native.options.sessionId}`]).executionId, native.executionId,
    "the conversation keeps the process the Stop kept");
  assert.equal(metadata.runtime, undefined);
  assert.equal((await f.provider.sessionState(f.context)).turn.active, false);
  assert.deepEqual(await f.store.readConversationLog("test"), []);
  assert.equal(events.some(event => event.type === "accepted" || event.type === "transcript"), false);
  await native.options.onEvent({ type: "user", uuid: inputs[0].messageId, session_id: native.options.sessionId });
  assert.deepEqual(await f.store.readConversationLog("test"), [], "a late acknowledgement cannot recreate the stopped admission");
});

test("main Claude canonical goal acknowledgement leaves Stop available and cannot commit a failed goal", async t => {
  const sent = Promise.withResolvers();
  const inputs = [];
  const f = await boundMainFixture(t, { configureProcess(native) {
    native.client.send = async (message, input) => {
      inputs.push({ message, ...input });
      sent.resolve(native);
    };
  } });
  const canonical = await f.open();
  const events = [];
  canonical.subscribe(event => events.push(event));
  let committed = 0;
  const pending = f.provider.updateGoal({ ...f.context, canonicalGoal: true, onGoalResult: () => { committed++; } }, {
    action: "set", expectedSegmentId: null, objective: "Tests pass", messageId: "unacknowledged-goal"
  }).then(value => ({ value }), error => ({ error }));
  const native = await sent.promise;
  assert.equal(committed, 0);
  assert.deepEqual(inputs.map(input => input.message), ["/goal Tests pass"]);
  let deadline;
  try {
    assert.deepEqual(await Promise.race([canonical.cancel(), new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error("Canonical Stop waited for goal acknowledgement.")), 2000);
    })]), { stopped: true });
  } finally { clearTimeout(deadline); }
  const result = await pending;
  assert.equal(result.value, undefined);
  assert.equal(result.error?.code, "assistant_claude_turn_failed");
  assert.equal(result.error?.message, "Claude's turn was stopped before it acknowledged the prompt.");
  // The Stop withdrew the goal Claude had not begun and ended the turn with one interrupt; a canonical
  // conversation's Stop then stops the process too, with its exit proof.
  assert.deepEqual([native.interrupts, native.stopped], [1, true]);
  assert.deepEqual(native.requests.filter(request => request.subtype === "cancel_async_message").map(request => request.message_uuid),
    [inputs[0].messageId]);
  assert.equal(committed, 0, "a rejected command never reaches the original application post-result policy");
  assert.equal(inputs.length, 1);
  assert.deepEqual(await f.store.readConversationLog("test"), []);
  assert.equal((await f.store.readSession("test")).metadata.runtime, undefined);
  assert.equal(events.some(event => event.type === "accepted" || event.type === "transcript"), false);
  await native.options.onEvent({ type: "user", uuid: inputs[0].messageId, session_id: native.options.sessionId });
  assert.deepEqual(await f.store.readConversationLog("test"), []);
  // Claude's history never recorded the command and no native work remains, so
  // the stopped goal is proven unsent and its Retry may send it once.
  assert.deepEqual(await canonical.inspectDelivery({ messageId: "unacknowledged-goal" }), {
    status: "not-sent", messageId: "unacknowledged-goal",
    error: "This message was not sent. Review it before sending a new message.",
    messageCode: "assistant.conversation.messageNotSent", messageParams: {}
  });
  assert.equal(inputs.length, 1, "inspection itself never resends a goal command");
});


// Measured 10.2 s (idle) and 3.2 s (active) on a 2-CPU test machine on 24 Dec 2026, and 29.3 s and 6.7 s when other checks
// shared that machine: a real terminals service, a stand-in Claude and several daemon restarts, so the idle case is over
// JSKIT's 10 s.
for (const busyGoal of [false, true]) test(`main Claude terminal service uses actual owners for an ${busyGoal ? "active" : "idle"} goal`, { timeout: 60_000 }, async t => {
  let removeFixture;
  const f = await fixture({ after(callback) { removeFixture = callback; } });
  // Its goal facade's preparation carries no person, which only the standalone editor takes for its owner
  // (actsAsWorkspaceOwner): this test is that editor while it runs.
  configureStudioProjectContext({ env: process.env, runtimeProfile: { projectCatalogEnabled: false } });
  // The service's Claude credential home is the process's HOME (serviceAssistant.js, appCredentialContext), where its
  // account check runs: on a test machine that is a system location the path guard refuses ("test ran a command inside
  // a system location"), so this test's HOME is its own folder while it runs.
  const home = process.env.HOME;
  process.env.HOME = f.root;
  let service;
  t.after(async () => {
    try { await service?.close(); }
    finally {
      process.env.HOME = home;
      configureStudioProjectContext({ env: process.env });
      await removeFixture();
    }
  });
  let recoveryLockContended;
  const store = createVibe64SessionStore({ projectContextRoot: f.root, projectRuntimeRoot: path.join(f.root, "runtime"),
    logger: { warn(record) {
      if (record.operation === "resume-agent-goal" && ["vibe64.session_lock.contended", "vibe64.session_lock.rejected"].includes(record.event)) {
        recoveryLockContended?.resolve(record);
      }
    } } });
  await store.createSession({ sessionId: "test", runtimeKind: "genesis",
    metadata: { ...f.context.session.metadata, label: "BoundClaude" } });
  const runtime = { ...f.context.runtime, stateRoot: path.join(f.root, "runtime"),
    projectContextRoot: f.root, store, getSession: id => store.readSession(id), getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    listSessions: async () => [await store.readSession("test")] };
  const project = {
    ...f.providerOptions.project,
    createRuntime: () => runtime,
    createRuntimeWithoutSource(options) { return this.createRuntime(options); },
    createSessionStore: () => store,
    currentServiceDataRoot: () => path.join(f.root, "service-data"),
    currentTargetRoot: () => f.root,
    listProjects: async () => ({ ok: true, projects: [{ slug: "claude-main-fixture", runtime: { open: true } }] }),
    readCurrentProject: async () => ({ path: f.root, projectContextRoot: f.root,
      sourceRoot: f.context.session.metadata.source_path, slug: "claude-main-fixture" }),
    projectInspectionEnvironment: async () => ({ VIBE64_RUNTIME_NAMESPACE: "test", VIBE64_WORKSPACE: "test" }),
    projectExecutionEnvironment: async () => ({}),
    readEnv: async () => ({ ok: true, records: [] }),
    runInProjectContext: async (_context, operation) => operation(),
    saveEnvUserValues: async () => ({ ok: true })
  };
  // Only native inference is synthetic. The service, manager, provider, shared
  // runtime, managed process transport and original session store are real.
  const command = path.join(f.root, "service-claude.cjs");
  const tracePath = path.join(f.root, "service-claude-trace.jsonl");
  const goalAcknowledgementGate = path.join(f.root, "hold-goal-acknowledgement");
  const goalAttachmentGate = path.join(f.root, "hold-goal-attachment");
  const recoveryToolProbe = path.join(f.root, "probe-recovery-tool-authority");
  await writeFile(command, `#!${process.execPath}
const { createInterface } = require('node:readline');
const { appendFileSync, existsSync, mkdirSync } = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const emit = value => process.stdout.write(JSON.stringify(value) + '\\n');
const trace = value => appendFileSync(${JSON.stringify(tracePath)}, JSON.stringify(value) + '\\n');
trace({ args, pid: process.pid });
if (args[0] === 'auth') {
  emit({ loggedIn: true, authMethod: 'claude.ai', email: 'owner@example.test' });
  process.exit(0);
}
const flag = args.includes('--resume') ? '--resume' : '--session-id';
const conversationId = args[args.indexOf(flag) + 1];
const directory = path.join(process.env.CLAUDE_CONFIG_DIR, 'projects', process.cwd().replace(/[^a-zA-Z0-9]/gu, '-'));
mkdirSync(directory, { recursive: true });
const record = value => appendFileSync(path.join(directory, conversationId + '.jsonl'), JSON.stringify(value) + '\\n');
const pauseTool = (name, id, input) => {
  emit({ type: 'assistant', uuid: id + '-message', message: { content: [
    { type: 'tool_use', id, name: 'mcp__application__' + name, input }
  ] } });
  emit({ type: 'control_request', request_id: id, request: { subtype: 'mcp_message', server_name: 'application',
    message: { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: input, _meta: { 'claudecode/toolUseId': id } } }
  } });
};
createInterface({ input: process.stdin }).on('line', async line => {
  const frame = JSON.parse(line);
  trace({ frame, pid: process.pid });
  if (frame.type === 'control_request') {
    if (frame.request.subtype === 'initialize') emit({ type: 'system', subtype: 'init', capabilities: ['interrupt_send_now_v1'] });
    emit({ type: 'control_response', response: { subtype: 'success', request_id: frame.request_id,
      response: { models: [{ value: 'sonnet', supportedEffortLevels: ['high'] }] } } });
    if (frame.request.subtype === 'interrupt') emit({ type: 'result', subtype: 'success', terminal_reason: 'aborted_streaming', result: '' });
    return;
  }
  if (frame.type === 'control_response' && ['self-pause-contract', 'self-resume-contract', 'self-resume-again-contract', 'self-block-contract', 'self-block-goal-contract'].includes(frame.response.request_id)) {
    const action = frame.response.request_id.startsWith('self-block') ? 'block' : frame.response.request_id.startsWith('self-resume') ? 'resume' : 'pause';
    pauseTool('assistant_action_execute', frame.response.request_id.replace('-contract', '-execute'), { actionId: 'vibe64.terminals.main-goal.' + action, version: 1,
      input: action === 'block' ? { reason: 'The human must supply the missing approval code.' } : {} });
    return;
  }
  if (frame.type === 'control_response' && frame.response.request_id.endsWith('-execute')) {
    const receipt = { type: 'user', message: { content: [{ type: 'tool_result',
      tool_use_id: frame.response.request_id, content: JSON.stringify(frame.response.response) }] } };
    record(receipt);
    emit(receipt);
    // After Resume, Claude ends its reply; the goal continues in its own turn.
    if (frame.response.request_id.startsWith('self-resume')) emit({ type: 'result', subtype: 'success', result: 'Resuming the goal.' });
    return;
  }
  if (frame.type !== 'user') return;
  record(frame);
  const text = frame.message.content;
  if (text.startsWith('/goal ')) {
    while (existsSync(${JSON.stringify(goalAcknowledgementGate)})) await new Promise(resolve => setTimeout(resolve, 5));
    emit(frame);
    while (existsSync(${JSON.stringify(goalAttachmentGate)})) await new Promise(resolve => setTimeout(resolve, 5));
    const condition = text.slice(6);
    const marker = { type: 'attachment', uuid: frame.uuid + '-goal', timestamp: new Date().toISOString(), attachment: {
      type: 'goal_status', condition: condition === 'clear' ? 'Tests pass' : condition, sentinel: true, met: condition === 'clear'
    } };
    record(marker);
    record({ ...frame, parentUuid: marker.uuid });
    if (condition === 'clear') emit({ type: 'result', subtype: 'success', local_command: 'goal', user_message_uuid: frame.uuid, result: '' });
    if (condition === 'BLOCK_ON_GOAL') setTimeout(() => pauseTool('assistant_action_contract', 'self-block-goal-contract', { actionId: 'vibe64.terminals.main-goal.block', version: 1 }), 50);
    if (condition !== 'clear' && existsSync(${JSON.stringify(recoveryToolProbe)})) setTimeout(() => pauseTool('assistant_action_contract', 'recovery-authority-contract', { actionId: 'vibe64.terminals.main-goal.pause', version: 1 }), 50);
    return;
  }
  emit(frame);
  if (/(Pause|Block|Resume|Resume again) through the admitted application tool/u.test(text)) {
    const action = text.includes('Block through') ? 'block' : text.includes('Resume') ? 'resume' : 'pause';
    const id = text.includes('Resume again') ? 'self-resume-again' : 'self-' + action;
    pauseTool('assistant_action_contract', id + '-contract', { actionId: 'vibe64.terminals.main-goal.' + action, version: 1 });
    return;
  }
  emit({ type: 'stream_event', event: { type: 'message_start', message: { id: frame.uuid + '-reply' } } });
  emit({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } });
  emit({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Service progress' } } });
});
`, { mode: 0o700 });
  const publications = [];
  const streamed = Promise.withResolvers();
  const deliveryDiagnostics = [];
  const firstResponseTiming = Promise.withResolvers();
  const recordDeliveryDiagnostic = record => {
    deliveryDiagnostics.push(record);
    if (record.event === "vibe64.agent_message.delivery_timing" && record.stage === "first-response") firstResponseTiming.resolve();
  };
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  const actor = { username: "service-owner", uid: 73, role: "owner" };
  let recoveredActorReads = 0;
  // Main turns whose follow-up work has ended, as the service announces each.
  let mainTurnsSettled = 0;
  const conversationTurns = { admitted: async () => null, starting: async () => null,
    settled: async (_sessionId, conversationId) => { if (!conversationId) mainTurnsSettled++; } };
  const createService = () => {
    const value = createTerminalService(terminalsServiceCollaborators({ project, actions, conversationTurns,
    logger: { info: recordDeliveryDiagnostic, warn: recordDeliveryDiagnostic, error: recordDeliveryDiagnostic },
    env: { ...f.providerOptions.env, VIBE64_CLAUDE_COMMAND: command, JSKIT_REALTIME_DEBUG: "1",
      VIBE64_SYSTEM_ROOT: path.join(f.root, "system"), VIBE64_RUNTIME_NAMESPACE: "test", VIBE64_WORKSPACE: "test" },
    codexTerminalController: { codexToolHomeRequired: false,
      codexAppServerProviderOptions: { systemRoot: path.join(f.root, "system") } },
    publishSessionChanged: { agentTerminal: async (_sessionId, event) => {
      publications.push(event);
      if (event.reason === "assistant-stream" && event.payload.conversationStream.messages.some(message => message.text === "Service progress")) streamed.resolve();
    } }
  }));
    value.configureAssistantRuntime({
      resolveAssistantUser: async user => user?.username === actor.username ? actor : user,
      createActionContext(user) {
        assert.equal(user.username, actor.username);
        return { channel: "internal", surface: "app", resolveAssistantUser: async () => {
          recoveredActorReads++; return actor;
        } };
      },
      authorizeProjectMessage: async user => user?.username === actor.username ? actor : user
    });
    return value;
  };
  service = createService();
  const options = { runtime, vibe64User: actor };
  const originalGoalRequest = { headers: { cookie: "fixture-session" } };
  let requireGoalRequest = false;
  registerVibe64ActionContext(actions, {
    projectContext: { currentPracticeProjectScope: () => null, projectsRoot: path.dirname(f.root), async readWorkspaceProject() {
      return { project: { projectRoot: f.root, projectRuntimeRoot: runtime.stateRoot } };
    } },
    resolveUser: async ({ request, context }) => typeof context.resolveAssistantUser === "function"
      ? context.resolveAssistantUser()
      : !requireGoalRequest || request?.headers?.cookie === originalGoalRequest.headers.cookie ? actor : null,
    authorizeProject: async ({ slug }) => assert.equal(slug, "claude-main-fixture")
  });
  // Daemon recreation below must leave the browser facade using the current owner. `slowProjectOpenMs` makes the
  // next Main chat send's project open take that long, as after a restart on a loaded machine.
  let slowProjectOpenMs = 0;
  const terminals = new Proxy({}, { get: (_target, key) => {
    if (key !== "openProjectRuntime" || !slowProjectOpenMs) return service[key];
    const ms = slowProjectOpenMs;
    slowProjectOpenMs = 0;
    return async (...args) => {
      // jskit-test: fixed-wait - the latency of a slow project open this stand-in terminals service simulates, as after a restart on a loaded machine (slowProjectOpenMs)
      await new Promise(resolve => setTimeout(resolve, ms));
      return service.openProjectRuntime(...args);
    };
  } });
  const sessions = createSessionService({ actions, project, terminals });
  actions.register({ contributorId: "test.claude-main-goals", domain: "vibe64",
    actions: [...createSessionActions({ sessions: withMainChatOperations(sessions) }), ...createTerminalActions({ terminals })]
      .map(definition => ({ channels: ["api", "automation", "internal"], surfaces: ["app"], ...definition })) });
  // Its sends are followed to their delivery, as the page follows them: on a loaded machine a send can outlast the
  // editor's two-second answer and answer as held.
  const goalFacade = await sessions.browserConversations.open({
    id: mainConversationId({ projectSlug: "claude-main-fixture", sessionId: "test" }), context: { channel: "internal", surface: "app", requestMeta: { request: originalGoalRequest } }
  });
  const goalProject = (await actions.execute({ actionId: ACTION_READ_CONVERSATION_CONTEXT,
    input: { projectSlug: "claude-main-fixture", sessionId: "test" }, context: { channel: "internal", surface: "app" } })).project;
  // Keep raw service calls in the same project namespace; each command still supplies its own actor.
  await runWithProjectRequestContext({ ...goalProject, vibe64User: null }, async () => {
    const emptyGoalRead = await goalFacade.readGoal();
    assert.equal(emptyGoalRead.status, "available");
    assert.equal(emptyGoalRead.goal, null);
    const state = await service.agentSessionState("test", { ...options, session: await store.readSession("test") });
    assert.ok(state.thread.id);
    const browserAuthority = { sessionId: "test", projectSlug: "claude-main-fixture", actorId: String(actor.uid),
      requestContext: { channel: "internal", surface: "app" } };
    const browser = await service.openBrowserConversation("test", { ...options, browserAuthority });
    const releaseBrowser = await browser.subscribe(() => {});
    await browser.read();
    releaseBrowser();
    await assert.rejects(service.openBrowserConversation("test", { ...options,
      browserAuthority: { ...browserAuthority, actorId: "another-person" } }), { code: "conversation_forbidden" });
    const browserTimings = deliveryDiagnostics.filter(event => event.event === "vibe64.conversation.browser_timing");
    assert.ok(browserTimings.some(event => event.phase === "session-read" && event.completed));
    assert.ok(browserTimings.some(event => event.phase === "native-open" && event.completed));
    for (const operation of ["open", "read"]) {
      assert.ok(browserTimings.some(event => event.phase === "authorization" && event.operation === operation && event.allowed));
    }
    assert.ok(browserTimings.filter(event => event.phase === "authorization" && event.operation === "subscribe")
      .every(event => !event.allowed || event.durationMs >= 100), "Healthy streaming checks do not log per token");
    assert.ok(browserTimings.some(event => event.phase === "authorization" && event.allowed === false));
    assert.ok(browserTimings.every(event => Number.isFinite(event.durationMs) && event.durationMs >= 0));
    assert.equal(JSON.stringify(browserTimings).includes(actor.username), false);
    assert.equal(emptyGoalRead.target.segmentId, `claude:${state.thread.id}`,
      "the empty-goal read returns its selected identity without a second target lookup");
    // The fake Claude appends whole lines while this reads them, and a reader can
    // see part of a long one: only lines that end in a newline are complete. The
    // trace only grows, so each read parses just the lines added since the last
    // one, not the whole file again (about 400 KB by the end of the test).
    const traced = { rows: [], bytes: 0 };
    const trace = async () => {
      let file;
      try { file = await open(tracePath, "r"); }
      catch (error) { if (error.code === "ENOENT") return []; throw error; }
      try {
        const { size } = await file.stat();
        if (size > traced.bytes) {
          const added = Buffer.alloc(size - traced.bytes);
          const { bytesRead } = await file.read(added, 0, added.length, traced.bytes);
          const complete = added.subarray(0, bytesRead).lastIndexOf("\n") + 1;
          traced.rows.push(...added.subarray(0, complete).toString("utf8").split("\n").filter(Boolean).map(JSON.parse));
          traced.bytes += complete;
        }
      } finally { await file.close(); }
      return [...traced.rows];
    };
    assert.equal((await trace()).some(row => row.args?.includes("--print")), false, "inspection does not start native inference");
    await assert.rejects(goalFacade.updateGoal({ action: "set", objective: "clear", messageId: "invalid-goal-condition",
      expectedSegmentId: emptyGoalRead.target.segmentId }), {
      code: "conversation_invalid_goal", statusCode: 400, delivery: "not-sent"
    });
    assert.notEqual(JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent || "null")?.active, true,
      "pre-dispatch validation cannot leave an active continuation intent behind");
    assert.equal((await trace()).some(row => row.frame?.type === "user"), false);
    const request = { message: "Work", messageId: "service-main" };
    const sent = await service.sendAgentMessage("test", request, options);
    assert.equal(sent.delivered, true);
    assert.equal(sent.thread.id, state.thread.id);
    await streamed.promise;
    await firstResponseTiming.promise;
    const timingStages = deliveryDiagnostics.filter(event => event.event === "vibe64.agent_message.delivery_timing" &&
      event.messageId === request.messageId).map(event => event.stage);
    const milestones = ["received", "preparation-started", "provider-started", "runtime-ready",
      "dispatch-started", "native-acknowledged", "receipt-persisted", "accepted"];
    // Finer marks may appear between these milestones; the milestones keep their order.
    assert.deepEqual(timingStages.filter(stage => milestones.includes(stage)).slice(0, 8), milestones);
    if (timingStages.includes("authorized")) assert.ok(timingStages.includes("git-actor"), "Preparation marks its Git actor on the delivery observer.");
    assert.equal(timingStages.filter(stage => stage === "first-response").length, 1);
    assert.ok(deliveryDiagnostics.some(event => event.event === "vibe64.agent_message.lock_acquired" && event.messageId === request.messageId));
    assert.ok(deliveryDiagnostics.some(event => event.event === "vibe64.agent_message.delivery_finished" && event.delivered));
    assert.equal(JSON.stringify(deliveryDiagnostics.filter(event => event.event?.startsWith("vibe64.agent_message."))).includes('"Work"'), false);
    assert.ok(publications.some(event => event.reason === "claude-stream-message-delivered"));
    assert.equal((await service.agentSessionState("test", { ...options, session: await store.readSession("test") })).turn.active, true);
    assert.equal((await service.sendAgentMessage("test", request, options)).duplicate, true);
    let rows = await store.readConversationLog("test");
    assert.deepEqual(rows.flatMap(turn => turn.messages).filter(message => message.role === "user").map(message => message.messageId), ["service-main"]);
    assert.equal(rows[0].metadata.actorId, actor.username);
    assert.equal((await trace()).filter(row => row.frame?.type === "user").length, 1, "duplicate delivery never invokes native Send again");
    assert.equal((await trace()).filter(row => row.args?.includes("--print")).length, 1);
    const stopped = await service.interruptAgentTurn("test", {}, options);
    assert.equal(stopped.interrupted, true);
    // Stop ends Claude's turn with its interrupt, as Esc does in Claude Code, and keeps the managed
    // native process, so background agents and commands run on.
    const nativePid = (await trace()).find(row => row.args?.includes("--print")).pid;
    assert.doesNotThrow(() => process.kill(nativePid, 0), "Stop keeps the managed native process");
    assert.equal((await trace()).filter(row => row.pid === nativePid && row.frame?.request?.subtype === "interrupt").length, 1,
      "Stop is one interrupt of the running process");
    assert.equal((await service.agentSessionState("test", { ...options, session: await store.readSession("test") })).turn.active, false);
    assert.notEqual(JSON.parse((await store.readSession("test")).metadata[`claude_conversation_${state.thread.id}`]).executionId, "",
      "the conversation keeps the process the Stop kept");

    async function startGoal(input, representation) {
      const before = (await trace()).filter(row => row.frame?.type === "user").length;
      const deadline = Date.now() + 5000;
      let result;
      for (;;) {
        result = representation?.canonical
          ? await goalFacade.updateGoal(input)
          : await service.updateAgentGoal("test", { ...options, ...input });
        if (result?.ok !== false || result.code !== "vibe64_agent_write_mode_busy" || result.retryable !== true) break;
        assert.equal((await trace()).filter(row => row.frame?.type === "user").length, before,
          "the original write-mode busy response rejects before native goal admission");
        if (Date.now() >= deadline) break;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      return result;
    }
    const started = await startGoal({ action: "set", objective: "Tests pass" });
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.threadId, state.thread.id);
    assert.equal(started.goal.status, "active");
    const goal = { threadId: started.threadId, createdAt: started.goal.createdAt, objective: started.goal.objective };
    await assert.rejects(service.updateAgentGoal("test", { ...options, ...goal, action: "pause", createdAt: -1 }), /goal changed/u);
    const paused = await service.updateAgentGoal("test", { ...options, ...goal, action: "pause" });
    assert.equal(paused.goal.status, "paused");
    assert.equal((await service.readAgentGoal("test", options)).goal.status, "paused");
    // The Stop kept the process, so the goal ran on it. Pause ends the goal's turn, stands Claude's own
    // goal checker down on that still-running process, so "Goal cleared" sits beside the Pause, and
    // then stops the process.
    assert.deepEqual((await trace()).filter(row => row.frame?.type === "user").map(row => [row.pid, row.frame.message.content]),
      // The request the person sent ends with Work in parallel's line; the goal commands go as typed.
      [[nativePid, `Context: Work\n\n${WORK_IN_PARALLEL_LINE}`], [nativePid, "/goal Tests pass"], [nativePid, "/goal clear"]]);
    assert.equal((await trace()).filter(row => row.args?.includes("--print")).length, 1);
    assert.throws(() => process.kill(nativePid, 0), { code: "ESRCH" }, "Pause returns only after the managed native process has exited");
    rows = await store.readConversationLog("test");
    assert.equal(rows.flatMap(turn => turn.messages).filter(message => message.role === "user").length, 2);
    assert.equal(rows.some(turn => turn.metadata.runtime), false);
    const metadata = (await store.readSession("test")).metadata;
    assert.equal(metadata.runtime, undefined);
    assert.equal(JSON.parse(metadata.assistant_changeover).engines.claude.pending, undefined);
    assert.equal(metadata.claude_conversation_id, state.thread.id);

    await service.updateAgentGoal("test", { ...options, ...goal, action: "cancel" });
    // Raw Cancel acknowledges /goal clear before its terminal result is drained.
    // Finish that original native command before this separate canonical journey.
    const clearDeadline = Date.now() + 5000;
    let clearedState;
    for (;;) {
      clearedState = await service.agentSessionState("test", { ...options, session: await store.readSession("test") });
      assert.equal(clearedState.thread.id, state.thread.id, "goal clear retains the original native thread");
      if (clearedState.turn?.active === false) break;
      assert.ok(Date.now() < clearDeadline, "the admitted goal clear reaches its original terminal state");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.notEqual(clearedState.turn.state, "failed", clearedState.turn.error);
    assert.equal((await service.readAgentGoal("test", options)).goal, null);
    const routedSelection = { ...defineVibe64AssistantSelection(f.context.assistantSelection), selectionSource: "explicit" };
    await createAssistantRoutingStore({ systemRoot: path.join(f.root, "system") }).write({
      owner: { senior: routedSelection, junior: routedSelection }, nonOwner: {}
    }, 0);
    await store.writeMetadataValue("test", "assistant_routing", JSON.stringify({ mode: "senior" }));
    if (busyGoal) {
      const working = await service.sendAgentMessage("test", { message: "Continue working", messageId: "before-busy-goal" }, options);
      assert.equal(working.delivered, true);
      assert.equal((await service.agentSessionState("test", { ...options, session: await store.readSession("test") })).turn.active, true);
    }
    if (!busyGoal) {
      await store.writeMetadataValue("test", "assistant_goal_intent", "null");
      const preparationEntered = Promise.withResolvers();
      const preparationRelease = Promise.withResolvers();
      t.signal.addEventListener("abort", () => preparationRelease.resolve(), { once: true });
      const waitStoppedIntent = async () => {
        const deadline = Date.now() + 5000;
        while (JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).active) {
          assert.ok(Date.now() < deadline, "Stop records its intent before waiting for native preparation");
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      };
      let holdPreparation = true;
      service.configureAssistantRuntime({ async resolveAssistantUser(user) {
        if (holdPreparation) {
          holdPreparation = false;
          preparationEntered.resolve();
          await preparationRelease.promise;
        }
        return user;
      } });
      const beforeStoppedSet = (await trace()).filter(row => row.frame?.type === "user").length;
      const stoppedSet = startGoal({ action: "set",
        expectedSegmentId: `claude:${state.thread.id}`, objective: "Do not dispatch this stopped goal",
        messageId: "stopped-first-goal" }, { canonical: true }).then(value => ({ value }), error => ({ error }));
      await Promise.race([preparationEntered.promise, stoppedSet.then(result => {
        throw new Error(`Goal ended before preparation gate: ${result.error?.message || JSON.stringify(result.value)}`);
      })]);
      assert.equal(JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).active, true,
        "the first goal records intent before asynchronous preparation");
      const stoppingPreparation = service.interruptAgentTurn("test", {}, options);
      await waitStoppedIntent();
      preparationRelease.resolve();
      await stoppingPreparation;
      assert.match((await stoppedSet).error?.message || "", /stopped during preparation/u);
      assert.equal((await trace()).filter(row => row.frame?.type === "user").length, beforeStoppedSet);
      assert.equal(JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).active, false,
        "Stop cannot be undone by a late first-goal preparation");

      const dispatchEntered = Promise.withResolvers();
      const dispatchRelease = Promise.withResolvers();
      t.signal.addEventListener("abort", () => dispatchRelease.resolve(), { once: true });
      let holdDispatch = true;
      service.configureAssistantRuntime({ async resolveAssistantUser(user) {
        const intent = JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent || "null");
        if (holdDispatch && intent?.selection && intent.pending?.messageId === "stopped-authorized-goal") {
          holdDispatch = false;
          dispatchEntered.resolve();
          await dispatchRelease.promise;
        }
        return user;
      } });
      const stoppedDispatch = startGoal({ action: "set",
        expectedSegmentId: `claude:${state.thread.id}`, objective: "Do not dispatch after authorization",
        messageId: "stopped-authorized-goal" }, { canonical: true }).then(value => ({ value }), error => ({ error }));
      await Promise.race([dispatchEntered.promise, stoppedDispatch.then(result => {
        throw new Error(`Goal ended before dispatch gate: ${result.error?.message || JSON.stringify(result.value)}`);
      })]);
      const stoppingDispatch = service.interruptAgentTurn("test", {}, options);
      await waitStoppedIntent();
      dispatchRelease.resolve();
      await stoppingDispatch;
      assert.match((await stoppedDispatch).error?.message || "", /stopped before dispatch/u);
      assert.equal((await trace()).filter(row => row.frame?.type === "user").length, beforeStoppedSet,
        "Stop during final account authorization prevents native dispatch");
      assert.equal(JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).active, false);
    }
    const processCountBeforeGoal = (await trace()).filter(row => row.args?.includes("--print")).length;
    await writeFile(goalAcknowledgementGate, "hold");
    let canonicalSettled = false;
    const canonicalCommand = { action: "set", expectedSegmentId: `claude:${state.thread.id}`,
      objective: "Verify the service", messageId: "service-canonical-goal" };
    const canonicalResult = startGoal(canonicalCommand, { canonical: true }).then(value => {
      canonicalSettled = true;
      return { value };
    }, error => {
      canonicalSettled = true;
      return { error };
    });
    const nativeObjective = canonicalCommand.objective;
    const frameDeadline = Date.now() + 5000;
    while (!(await trace()).some(row => row.frame?.type === "user" && row.frame.message.content === `/goal ${nativeObjective}`)) {
      if (canonicalSettled) {
        const result = await canonicalResult;
        assert.fail(`Canonical goal ended before dispatch: ${result.error?.message || JSON.stringify(result)}`);
      }
      assert.ok(Date.now() < frameDeadline, "canonical service goal reached the original native sender");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(canonicalSettled, false);
    assert.equal((await store.readSession("test")).metadata.assistant_routing_goal, undefined,
      "preparing and writing native history does not commit the application goal pin before acknowledgement");
    assert.equal((await store.readConversationLog("test")).some(turn => turn.user?.messageId === canonicalCommand.messageId), false);
    // Save a different role while native acknowledgement is still held. Its
    // next-turn pin must survive the older goal-start completion callback.
    await store.writeMetadataValue("test", "assistant_routing", JSON.stringify({ mode: "junior" }));
    await writeFile(goalAttachmentGate, "hold");
    await rm(goalAcknowledgementGate);
    while (!await store.conversationMessageIdExists("test", canonicalCommand.messageId)) {
      assert.ok(Date.now() < frameDeadline, "native admission is saved before its attachment");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    // jskit-test: fixed-wait - the window in which the goal command, its attachment held, must stay unsettled: JSKIT assistant-core's updateGoal (claudeTurn.js) reads Claude's history every goalAttachmentPollMs (250 ms) until the goal attachment names the command, and emits goal-updated only then; a read that finds it still held reports nothing, so only an event for each such read would let a test wait for one
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(canonicalSettled, false, "command acknowledgement cannot adopt an older goal snapshot");
    assert.equal(JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).pending.messageId, canonicalCommand.messageId);
    await rm(goalAttachmentGate);
    const accepted = await canonicalResult;
    assert.equal(accepted.error, undefined);
    assert.equal(accepted.value.status, "accepted");
    assert.equal(accepted.value.messageId, canonicalCommand.messageId);
    assert.doesNotMatch(JSON.stringify(accepted.value), /"(?:nativeResult|session|threadId)"\s*:/u);
    let pinned = JSON.parse((await store.readSession("test")).metadata.assistant_routing_goal);
    assert.equal(pinned.objective, canonicalCommand.objective);
    assert.equal(pinned.selection.engineId, "claude");
    assert.equal(pinned.status, "active");
    assert.equal(pinned.mode, "junior");
    const readView = await goalFacade.readGoal();
    let visible = readView.goal;
    assert.equal(readView.target.segmentId, `claude:${state.thread.id}`);
    assert.equal(readView.target.capabilities.goalBudgets, false);
    assert.equal(readView.target.capabilities.goalCommands.set.delivery, "message");
    assert.equal(readView.target.capabilities.goalCommands.pause.delivery, "control");
    assert.equal(visible.objective, canonicalCommand.objective);
    const nativeHistory = await readClaudeHistory({ configRoot: f.providerOptions.env.CLAUDE_CONFIG_DIR,
      workdir: f.context.session.metadata.source_path, conversationId: state.thread.id });
    assert.equal(nativeHistory.goal.objective, nativeObjective);
    assert.doesNotMatch(nativeHistory.goal.objective, /Vibe64 role|Auto plan/);
    if (busyGoal) assert.equal((await trace()).filter(row => row.args?.includes("--print")).length, processCountBeforeGoal,
      "setting a busy goal retains its current native process and instructions");
    for (const key of ["engineId", "modelProviderId", "agentId", "modelId", "variantId"]) {
      assert.equal(pinned.selection[key], routedSelection[key], `goal retains selected ${key}`);
    }
    assert.equal(visible.id, createHash("sha256").update(JSON.stringify([
      state.thread.id, nativeHistory.goal.createdAt, nativeObjective
    ])).digest("hex"), "display decoration never changes the canonical native identity");
    const pinBeforeDuplicate = (await store.readSession("test")).metadata.assistant_routing_goal;
    let nativeMessagesBeforeDuplicate = (await trace()).filter(row => row.frame?.type === "user").length;
    const duplicateGoal = await startGoal({ ...canonicalCommand, objective: "A changed retry" }, { canonical: true });
    assert.equal(duplicateGoal.duplicate, true);
    assert.equal(duplicateGoal.turnId, accepted.value.turnId);
    assert.equal((await trace()).filter(row => row.frame?.type === "user").length, nativeMessagesBeforeDuplicate);
    assert.equal((await store.readSession("test")).metadata.assistant_routing_goal, pinBeforeDuplicate,
      "an existing UUID has no new native result and cannot commit a different goal pin");
    let intentBeforeRestart = JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent);
    assert.equal(intentBeforeRestart.active, true);
    assert.equal(intentBeforeRestart.pending, null);
    assert.equal(intentBeforeRestart.native.objective, nativeObjective);
    assert.equal(intentBeforeRestart.actor.username, actor.username);
    await service.close();
    assert.equal(JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).active, true,
      "daemon shutdown preserves the person's active goal intent");
    service = createService();
    // After a deploy restart a goal's Claude turn is no longer running. It once
    // read paused, though nobody had paused it, while recovery resumed it.
    // Only Pause makes a goal read paused.
    const unpausedAfterRestart = await service.readCanonicalAgentGoal("test", options);
    assert.equal(unpausedAfterRestart.goal.status, "active",
      "a goal nobody paused reads active after a restart, so its control offers Pause, not Resume");
    assert.equal(JSON.parse((await store.readSession("test")).metadata.assistant_routing_goal).status, "active");
    if (!busyGoal) {
      const historyFile = await claudeHistoryPath({ configRoot: f.providerOptions.env.CLAUDE_CONFIG_DIR,
        workdir: f.context.session.metadata.source_path, conversationId: state.thread.id });
      const beforeLoopLimit = await readFile(historyFile.path, "utf8");
      await writeFile(historyFile.path, JSON.stringify({ type: "system", subtype: "informational",
        timestamp: new Date().toISOString(),
        content: "A hook blocked the turn from ending 9 consecutive times — overriding and ending turn." }) + "\n", { flag: "a" });
      const blocked = await service.recoverActiveGoals();
      assert.equal(blocked.results.at(-1).blocked, true, JSON.stringify(blocked));
      const blockedRead = await service.readCanonicalAgentGoal("test", options);
      assert.equal(blockedRead.goal.status, "blocked");
      assert.match(blockedRead.goal.reason, /Resolve the blocker/);
      assert.equal(JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).active, true,
        "a native blocker preserves the person's unfinished goal intent");
      assert.equal((await trace()).filter(row => row.frame?.type === "user").length, nativeMessagesBeforeDuplicate,
        "restart never blindly starts the same native loop again");
      await writeFile(historyFile.path, beforeLoopLimit + JSON.stringify({ type: "attachment",
        timestamp: new Date().toISOString(), attachment: { type: "goal_status", condition: nativeObjective,
          met: false, failed: true, reason: "The remaining checks need credentials from the user." } }) + "\n");
      const impossible = await service.recoverActiveGoals();
      assert.equal(impossible.results.at(-1).blocked, true, JSON.stringify(impossible));
      const impossibleRead = await service.readCanonicalAgentGoal("test", options);
      assert.equal(impossibleRead.goal.status, "blocked");
      assert.equal(impossibleRead.goal.reason, "The remaining checks need credentials from the user.");
      assert.equal((await trace()).filter(row => row.frame?.type === "user").length, nativeMessagesBeforeDuplicate,
        "a native failed evaluation must not be resumed after restart either");
      // At the account's usage limit, or out of credit, Claude's own message
      // ends the turn. A restart then sends nothing into that limit: the goal
      // waits, with the reset time, and continues by itself once the limit has
      // reset (resumesAt); out of credit it waits for the person's Resume.
      const resetsAt = Math.floor(Date.now() / 1000) + 5 * 60 * 60;
      for (const [label, limit, waitingFields] of [
        ["usage limit", { error: "rate_limit", apiError: "usage_limit_reached",
          apiErrorParams: { rate_limit_info: { status: "rejected", resetsAt, rateLimitType: "five_hour" } },
          text: "You've hit your session limit · resets 5am (UTC)" }, { resetsAt, resumesAt: resetsAt + LIMIT_RESET_MARGIN_MS / 1000 }],
        ["out of credit", { error: "billing_error", text: "Credit balance is too low" }, { outOfCredit: true, resumesAt: undefined }]
      ]) {
        const { text, ...apiError } = limit;
        await writeFile(historyFile.path, beforeLoopLimit + JSON.stringify({ type: "assistant",
          timestamp: new Date().toISOString(), isApiErrorMessage: true, ...apiError,
          message: { role: "assistant", model: "<synthetic>", content: [{ type: "text", text }] } }) + "\n");
        await service.close();
        service = createService();
        const waiting = await service.recoverActiveGoals();
        assert.equal(waiting.results.at(-1).waiting, true, `${label}: ${JSON.stringify(waiting)}`);
        const waitingRead = await service.readCanonicalAgentGoal("test", options);
        assert.equal(waitingRead.goal.status, "usageLimited", label);
        for (const [key, value] of Object.entries(waitingFields)) assert.equal(waitingRead.goal[key], value, `${label}: ${key}`);
        assert.equal((await trace()).filter(row => row.frame?.type === "user").length, nativeMessagesBeforeDuplicate,
          `${label}: a restart sends no turn into the limit`);
        assert.equal(JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).active, true,
          `${label}: the person's request to keep working is kept for their Resume`);
      }
      await service.close();
      await writeFile(historyFile.path, beforeLoopLimit);
      service = createService();
      service.configureAssistantRuntime({ authorizeProjectMessage: async () => {
        throw new Error("The original actor no longer has project access.");
      } });
      const denied = await service.recoverActiveGoals();
      assert.equal(denied.ok, false);
      assert.match(denied.results[0].error, /actor no longer/u);
      assert.match((await service.readCanonicalAgentGoal("test", options)).error, /actor no longer/u,
        "recovery failure remains visible without removing native goal controls");
      assert.equal((await trace()).filter(row => row.frame?.type === "user").length, nativeMessagesBeforeDuplicate);
      await service.close();
      await store.writeMetadataValue("test", "assistant_goal_intent", JSON.stringify({ ...intentBeforeRestart, native: null,
        pending: { action: "set", messageId: canonicalCommand.messageId, expectedSegmentId: canonicalCommand.expectedSegmentId,
          objective: nativeObjective } }));
      service = createService();
      const attachedAfterCrash = await service.recoverActiveGoals();
      assert.equal(attachedAfterCrash.results.at(-1).resumed, true, JSON.stringify(attachedAfterCrash));
      intentBeforeRestart = JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent);
      assert.equal(intentBeforeRestart.active, true);
      assert.equal(intentBeforeRestart.pending, null);
      nativeMessagesBeforeDuplicate++;
      assert.equal((await trace()).filter(row => row.frame?.type === "user").length, nativeMessagesBeforeDuplicate,
        "the original accepted attachment is reconciled, then exactly one Resume is sent");
      await service.close();
      await store.writeMetadataValue("test", "assistant_goal_intent", JSON.stringify({ ...intentBeforeRestart,
        pending: { action: "resume", messageId: canonicalCommand.messageId, objective: nativeObjective } }));
      service = createService();
      const unrelatedAttachment = await service.recoverActiveGoals();
      assert.equal(unrelatedAttachment.ok, false);
      assert.match(unrelatedAttachment.results.at(-1).error, /own native goal attachment/u);
      assert.equal((await trace()).filter(row => row.frame?.type === "user").length, nativeMessagesBeforeDuplicate,
        "an accepted old command cannot adopt a newer goal with identical text");
      await service.close();
      await store.writeMetadataValue("test", "assistant_goal_intent", JSON.stringify({ ...intentBeforeRestart,
        pending: { action: "resume", messageId: "unknown-goal-receipt", objective: nativeObjective } }));
      service = createService();
      // Claude proves this command never arrived: its history lacks it and no
      // work of it is pending. Recovery says so and still sends nothing itself.
      const neverSent = await service.recoverActiveGoals();
      assert.equal(neverSent.ok, false);
      assert.match(neverSent.results[0].error, /never reached the AI, so nothing was sent/u);
      assert.equal((await trace()).filter(row => row.frame?.type === "user").length, nativeMessagesBeforeDuplicate,
        "a goal command that never arrived is not replaced with a new Resume by recovery");
      await service.close();
      // The restarts below come long after the one that just resumed the goal, as the crash-loop rule needs to resume it.
      await store.writeMetadataValue("test", "assistant_goal_intent", JSON.stringify(longAfterLastResume(intentBeforeRestart)));
      service = createService();
    }
    if (!busyGoal) {
      // Exercise real lock expiry without spending its production minute in a
      // test; only the deadline is shortened at the existing store boundary.
      const held = Promise.withResolvers();
      const release = Promise.withResolvers();
      const preparing = store.runSessionExclusive("test", "agent-write-mode", async () => {
        held.resolve(); await release.promise;
      }, { operation: "prepare-workspace" });
      await held.promise;
      runtime.store = { ...store, runSessionExclusive(id, name, operation, lockOptions = {}) {
        if (lockOptions.operation === "resume-agent-goal") {
          assert.equal(lockOptions.waitMs, 60_000);
          lockOptions = { ...lockOptions, waitMs: 20 };
        }
        return store.runSessionExclusive(id, name, operation, lockOptions);
      } };
      try {
        const timedOut = await service.recoverActiveGoals();
        assert.equal(timedOut.ok, false);
        assert.equal(timedOut.results[0].code, "vibe64_agent_write_mode_busy");
        // The refusal names what holds the session.
        assert.match((await service.readCanonicalAgentGoal("test", options)).error,
          /The workspace is being prepared\. Try again when it is ready\./u);
        assert.equal((await trace()).filter(row => row.frame?.type === "user").length, nativeMessagesBeforeDuplicate,
          "lock timeout is visible and never dispatches or retries a goal");
      } finally { release.resolve(); runtime.store = store; }
      await preparing;
      await service.close();
      service = createService();
      // A session listed with an active goal, then removed before recovery reads it: recovery rules out from the
      // listing only a session whose listed goal is not active.
      runtime.listSessions = async () => {
        const session = await store.readSession("test");
        return [{ sessionId: "removed-during-recovery", metadata: { assistant_goal_intent: session.metadata.assistant_goal_intent } },
          session];
      };
    }
    const prepareEntered = Promise.withResolvers();
    const prepareReleased = Promise.withResolvers();
    recoveryLockContended = Promise.withResolvers();
    const preparing = store.runSessionExclusive("test", "agent-write-mode", async () => {
      prepareEntered.resolve();
      await prepareReleased.promise;
    }, { operation: "prepare-workspace" });
    await prepareEntered.promise;
    await writeFile(goalAttachmentGate, "hold");
    requireGoalRequest = true;
    await writeFile(recoveryToolProbe, "probe");
    const recovering = service.recoverActiveGoals();
    try {
      const contention = await recoveryLockContended.promise;
      assert.equal(contention.waitMs, 60_000, "restart recovery queues behind ordinary workspace preparation");
      assert.equal((await trace()).filter(row => row.frame?.type === "user").length, nativeMessagesBeforeDuplicate,
        "waiting for the preparation owner cannot dispatch a goal");
    } finally { prepareReleased.resolve(); }
    await preparing;
    const attachmentDeadline = Date.now() + 5000;
    while ((await trace()).filter(row => row.frame?.type === "user").length === nativeMessagesBeforeDuplicate) {
      assert.ok(Date.now() < attachmentDeadline, "restart Resume reaches native admission");
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    // jskit-test: fixed-wait - the window in which restart Resume, its attachment held, must keep its command pending: JSKIT assistant-core's updateGoal (claudeTurn.js) reads Claude's history every goalAttachmentPollMs (250 ms) until the goal attachment names the command, and emits goal-updated only then; a read that finds it still held reports nothing, so only an event for each such read would let a test wait for one
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).pending,
      "restart Resume retains its pending command until its own attachment arrives");
    await rm(goalAttachmentGate);
    const recovery = await recovering;
    assert.equal(recovery.ok, busyGoal, JSON.stringify(recovery));
    assert.equal(recovery.results.at(-1).resumed, true, "one removed session cannot suppress the next goal's recovery");
    const probeDeadline = Date.now() + 5000;
    let probe;
    while (!probe) {
      probe = (await trace()).findLast(row => row.frame?.type === "control_response" &&
        row.frame.response?.request_id === "recovery-authority-contract");
      assert.ok(Date.now() < probeDeadline, "Recovered native goal can discover its application control contract");
      if (!probe) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(probe.frame.response.subtype, "success", JSON.stringify(probe));
    assert.doesNotMatch(JSON.stringify(probe), /Log in to Vibe64|vibe64_auth_required/);
    assert.ok(recoveredActorReads > 0, "Recovered tools use host-issued fresh authority without a browser request");
    await rm(recoveryToolProbe);
    requireGoalRequest = false;
    if (!busyGoal) assert.equal(recovery.results[0].ok, false);
    runtime.listSessions = async () => [await store.readSession("test")];
    const framesAfterRecovery = (await trace()).filter(row => row.frame?.type === "user").length;
    assert.equal(framesAfterRecovery, nativeMessagesBeforeDuplicate + 1, "restart admits exactly one canonical Resume");
    await service.recoverActiveGoals();
    assert.equal((await trace()).filter(row => row.frame?.type === "user").length, framesAfterRecovery);
    visible = (await service.readCanonicalAgentGoal("test", options)).goal;
    assert.equal(visible.status, "active");
    if (busyGoal) {
      await service.close();
      // A restart long after the one that resumed the goal: restart recovery queues behind the preparation again.
      const resumedIntent = JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent);
      await store.writeMetadataValue("test", "assistant_goal_intent", JSON.stringify(longAfterLastResume(resumedIntent)));
      service = createService();
      const held = Promise.withResolvers();
      const release = Promise.withResolvers();
      recoveryLockContended = Promise.withResolvers();
      const preparing = store.runSessionExclusive("test", "agent-write-mode", async () => {
        held.resolve(); await release.promise;
      }, { operation: "prepare-workspace" });
      await held.promise;
      const recovering = service.recoverActiveGoals();
      let stopping;
      try {
        await recoveryLockContended.promise;
        stopping = service.interruptAgentTurn("test", {}, options);
        const deadline = Date.now() + 5000;
        while (JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).active) {
          assert.ok(Date.now() < deadline, "Stop records intent before waiting for the preparation lock");
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      } finally { release.resolve(); }
      await preparing;
      await stopping;
      assert.equal((await recovering).ok, false, "Stop prevents a queued automatic Resume");
      assert.equal((await trace()).filter(row => row.frame?.type === "user").length, framesAfterRecovery);
    }
    const differentSelection = { ...f.context.assistantSelection, engineId: "codex", agentId: "codex",
      modelProviderId: "openai", modelId: "gpt-6-astra" };
    await store.writeMetadataValue("test", "assistant_selection", JSON.stringify(differentSelection));
    const stoppingOptions = { runtime, vibe64User: { username: "reader", role: "member" } };
    const pinnedRead = await service.readCanonicalAgentGoal("test", stoppingOptions);
    assert.equal(pinnedRead.goal.id, visible.id);
    assert.equal(pinnedRead.target.segmentId, canonicalCommand.expectedSegmentId);
    assert.equal(pinnedRead.routing.selection.engineId, "claude");
    const stoppedGoal = await service.updateCanonicalAgentGoal("test", { ...stoppingOptions, action: "pause",
      expectedSegmentId: canonicalCommand.expectedSegmentId, expectedGoalId: visible.id });
    assert.equal(stoppedGoal.status, "paused");
    assert.equal((await store.readSession("test")).metadata.assistant_selection, JSON.stringify(differentSelection),
      "read and Pause retain the pinned goal target without rebinding the visible chat");
    pinned = JSON.parse((await store.readSession("test")).metadata.assistant_routing_goal);
    assert.equal(pinned.status, "paused");
    assert.equal(pinned.selection.engineId, "claude");
    assert.equal(JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).active, false);
    await service.close();
    service = createService();
    assert.equal((await service.recoverActiveGoals()).results[0].skipped, true);
    assert.equal((await trace()).filter(row => row.frame?.type === "user").length, framesAfterRecovery,
      "explicit Pause survives another daemon restart");
    rows = await store.readConversationLog("test");
    assert.equal(rows.filter(turn => turn.user?.messageId === canonicalCommand.messageId).length, 1);
    assert.equal(rows.some(turn => turn.metadata.runtime), false);
    assert.equal((await store.readSession("test")).metadata.runtime, undefined);
    if (!busyGoal) {
      await store.writeMetadataValue("test", "assistant_selection", JSON.stringify(routedSelection));
      const retainedGoal = await service.readAgentGoal("test", options);
      const currentGoal = await service.updateAgentGoal("test", { ...options, action: "resume",
        threadId: retainedGoal.threadId, createdAt: retainedGoal.goal.createdAt, objective: retainedGoal.goal.objective });
      assert.equal(currentGoal.goal.status, "active");
      await assert.rejects(actions.execute({ actionId: "vibe64.terminals.main-goal.pause",
        input: { projectSlug: "claude-main-fixture" }, context: { channel: "automation", surface: "app" } }), {
        code: "vibe64_main_goal_control_required"
      });
      assert.equal(JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).active, true,
        "Knowing the action ID is not authority to pause a Main goal");
      const prose = await sendFollowed(goalFacade, { messageId: "service-pause-prose", text: "I am paused.", steer: true });
      assert.equal(prose.delivered, true);
      assert.equal((await service.readAgentGoal("test", options)).goal.status, "active");
      assert.equal(JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).active, true,
        "Ordinary prose never substitutes for the structured Pause operation");
      const pauseReceipt = await sendFollowed(goalFacade, { messageId: "service-self-pause", text: "Pause through the admitted application tool.", steer: true });
      assert.equal(pauseReceipt.delivered, true);
      const pauseDeadline = Date.now() + 5000;
      let pauseCall;
      while (!pauseCall || pauseCall.status === "running") {
        const log = await store.readConversationLog("test");
        pauseCall = log.flatMap(turn => turn.metadata.applicationTools || []).find(call => call.id.endsWith("self-pause-execute"));
        // The failure's evidence is read only when the wait has failed: read on every pass, it cost more than the poll.
        if (Date.now() >= pauseDeadline) assert.fail(JSON.stringify({ pauseCall, frames: (await trace()).slice(-4) }));
        if (!pauseCall || pauseCall.status === "running") await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(pauseCall.status, "complete");
      assert.equal(pauseCall.result.ok, true, JSON.stringify(pauseCall.result));
      assert.equal(pauseCall.result.result.result.status, "paused");
      const afterPause = await service.readAgentGoal("test", options);
      assert.equal(afterPause.goal.status, "paused");
      assert.equal(afterPause.goal.objective, currentGoal.goal.objective);
      assert.equal(afterPause.goal.createdAt, currentGoal.goal.createdAt);
      assert.equal(JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).active, false);
      // Claude's own Pause or Block stops its process after the tool receipt; its goal checker stands down first,
      // beside that Pause or Block, so no "Goal cleared" lands above the person's next message.
      // The process to drain is the one that received the turn's last message (the Pause or Block, or the goal that
      // blocks), not the newest one: Vibe64 starts other Claude processes beside it (an account read starts one that
      // only initializes and exits). The stand-down takes as long as its interrupt and clear take, so the test's own
      // time limit bounds the wait, and a process that stays fails by name after 5 s.
      const drainsAfterStandingDown = async message => {
        const { pid } = (await trace()).findLast(row => row.frame?.type === "user");
        const drainDeadline = Date.now() + 5000;
        for (;;) {
          try { process.kill(pid, 0); }
          catch (error) { if (error.code === "ESRCH") break; throw error; }
          assert.ok(Date.now() < drainDeadline, `${message}: Claude process ${pid} was still running 5 s after its goal checker stood down`);
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.equal((await trace()).filter(row => row.frame?.type === "user").at(-1).frame.message.content, "/goal clear", message);
      };
      await drainsAfterStandingDown("Self-Pause stands Claude's goal checker down, then drains after its native tool receipt");
      const framesBeforeRestart = (await trace()).filter(row => row.frame?.type === "user").length;
      await service.close();
      service = createService();
      assert.equal((await service.recoverActiveGoals()).results[0].skipped, true);
      assert.equal((await trace()).filter(row => row.frame?.type === "user").length, framesBeforeRestart);
      const ordinary = await sendFollowed(goalFacade, { messageId: "service-after-paused-restart", text: "An ordinary message while the goal stays paused." });
      assert.equal(ordinary.delivered, true);
      assert.equal((await service.readAgentGoal("test", options)).goal.status, "paused");
      assert.equal(JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).active, false);
      const nativeInputs = (await trace()).filter(row => row.frame?.type === "user").slice(framesBeforeRestart);
      assert.equal(nativeInputs.length, 1, `no second goal clear lands above the person's message: ${JSON.stringify(nativeInputs)}`);
      assert.match(nativeInputs[0].frame.message.content, /An ordinary message while the goal stays paused/);
      // Asked in chat to continue the goal it paused, Claude resumes it through
      // Main's Resume action: the goal continues once that turn ends, once.
      const resumedGoalCommand = `/goal ${currentGoal.goal.objective}`;
      const resumedGoalCommands = async () => (await trace()).filter(row => row.frame?.type === "user" &&
        row.frame.message.content === resumedGoalCommand).length;
      const finishedToolCall = async id => {
        const deadline = Date.now() + 5000;
        for (;;) {
          const call = (await store.readConversationLog("test")).flatMap(turn => turn.metadata.applicationTools || [])
            .find(row => row.id.endsWith(id));
          if (call && call.status !== "running") return call;
          if (Date.now() >= deadline) assert.fail(JSON.stringify({ id, call, frames: (await trace()).slice(-4) }));
          await new Promise(resolve => setTimeout(resolve, 10));
        }
      };
      // What follows a Main turn's end runs after it: the turn's own follow-up work, which ends with
      // conversationTurns.settled, and the goal continuations that work started, which run beside it and log their
      // start and end. Once both have ended, a second continuation would already be in the trace: a goal command's
      // Resume returns only after the stand-in Claude process has read the command.
      const chatResumes = stage => deliveryDiagnostics.filter(event => event.event === `vibe64.agent_goal.chat_resume_${stage}`).length;
      const followUpsEnded = async (settledBefore, what) => {
        await eventually(() => mainTurnsSettled > settledBefore, `${what}: the turn's follow-up work ends`);
        await eventually(() => chatResumes("finished") === chatResumes("started"), `${what}: the goal continuations it started end`);
      };
      const commandsBeforeChatResume = await resumedGoalCommands();
      const settledBeforeChatResume = mainTurnsSettled;
      const resumesBeforeChatResume = chatResumes("started");
      const resumeReceipt = await sendFollowed(goalFacade, { messageId: "service-self-resume", text: "Resume through the admitted application tool.", steer: true });
      assert.equal(resumeReceipt.delivered, true);
      const resumeCall = await finishedToolCall("self-resume-execute");
      assert.equal(resumeCall.result.ok, true, JSON.stringify(resumeCall.result));
      assert.equal(resumeCall.result.result.result.status, "resuming");
      const chatResumeDeadline = Date.now() + 5000;
      while ((await service.readAgentGoal("test", options)).goal.status !== "active") {
        if (Date.now() >= chatResumeDeadline) assert.fail(JSON.stringify({ deliveryDiagnostics: deliveryDiagnostics.slice(-3),
          intent: (await store.readSession("test")).metadata.assistant_goal_intent, frames: (await trace()).slice(-3) }));
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const chatResumed = await service.readAgentGoal("test", options);
      assert.equal(chatResumed.goal.objective, currentGoal.goal.objective);
      const chatResumedIntent = JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent);
      assert.equal(chatResumedIntent.active, true, "a restart continues the goal resumed in chat");
      assert.ok(!chatResumedIntent.resumeRequested, JSON.stringify(chatResumedIntent));
      await eventually(async () => await resumedGoalCommands() > commandsBeforeChatResume, "the goal resumed in chat continues");
      await followUpsEnded(settledBeforeChatResume, "the goal resumed in chat");
      assert.equal(chatResumes("started"), resumesBeforeChatResume + 1, "the turn that asked for Resume continues the goal once");
      assert.equal(await resumedGoalCommands(), commandsBeforeChatResume + 1, "the goal resumed in chat continues once");
      assert.match(nativeInputs[0].frame.message.content,
        /goal is paused, not cleared[\s\S]*assistant_action_execute with \{"actionId":"vibe64\.terminals\.main-goal\.resume","input":\{\}\}/u,
        "Claude, whose own goal checker was cleared, was told the goal is paused and how to resume it");
      // With nothing to resume, Claude's Resume is refused and sends nothing.
      // The turn that asked for the Resume has ended, so these are new messages.
      const settledBeforeAgain = mainTurnsSettled;
      const resumesBeforeAgain = chatResumes("started");
      const againReceipt = await sendFollowed(goalFacade, { messageId: "service-self-resume-again", text: "Resume again through the admitted application tool." });
      assert.equal(againReceipt.delivered, true);
      const againCall = await finishedToolCall("self-resume-again-execute");
      assert.notEqual(againCall.result.ok, true, JSON.stringify(againCall.result));
      assert.match(JSON.stringify(againCall.result), /vibe64_main_goal_nothing_to_resume|no paused, blocked or waiting goal to resume/u);
      await followUpsEnded(settledBeforeAgain, "the refused Resume");
      assert.equal(chatResumes("started"), resumesBeforeAgain, "a refused Resume continues nothing");
      assert.equal((await service.readAgentGoal("test", options)).goal.status, "active");
      assert.equal(await resumedGoalCommands(), commandsBeforeChatResume + 1, "a refused Resume sends nothing");
      // The goal resumed in chat is the active goal Claude reports a blocker on.
      await assert.rejects(actions.execute({ actionId: "vibe64.terminals.main-goal.block",
        input: { projectSlug: "claude-main-fixture", reason: "Missing approval code" },
        context: { channel: "automation", surface: "app" } }), { code: "vibe64_main_goal_control_required" });
      const blockReceipt = await sendFollowed(goalFacade, { messageId: "service-self-block", text: "Block through the admitted application tool." });
      assert.equal(blockReceipt.delivered, true);
      const blockDeadline = Date.now() + 5000;
      let blockCall;
      while (!blockCall || blockCall.status === "running") {
        const log = await store.readConversationLog("test");
        blockCall = log.flatMap(turn => turn.metadata.applicationTools || []).find(call => call.id.endsWith("self-block-execute"));
        if (Date.now() >= blockDeadline) assert.fail(JSON.stringify({ blockCall, frames: (await trace()).slice(-4) }));
        if (!blockCall || blockCall.status === "running") await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(blockCall.status, "complete");
      assert.equal(blockCall.result.ok, true, JSON.stringify(blockCall.result));
      assert.equal(blockCall.result.result.result.status, "blocked");
      const blocked = await service.readAgentGoal("test", options);
      assert.equal(blocked.goal.status, "blocked");
      assert.equal(blocked.goal.reason, "The human must supply the missing approval code.");
      assert.equal(JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).active, true,
        "A model-reported external blocker does not manufacture a human Pause");
      await drainsAfterStandingDown("Self-Block stands Claude's goal checker down, then drains after its native tool receipt");
      const blockedFrames = (await trace()).filter(row => row.frame?.type === "user").length;
      await service.close();
      service = createService();
      assert.equal((await service.recoverActiveGoals()).results[0].blocked, true);
      assert.equal((await trace()).filter(row => row.frame?.type === "user").length, blockedFrames,
        "Restart retains the blocker without invoking Claude again");
      // On 24 Nov 2026 this send outlasted the editor's two-second answer on a loaded test host and answered as held.
      slowProjectOpenMs = 2_500;
      const blockedOrdinary = await sendFollowed(goalFacade, { messageId: "service-blocked-ordinary", text: "Explain the blocker without resuming." });
      assert.equal(blockedOrdinary.delivered, true);
      assert.equal((await service.readAgentGoal("test", options)).goal.status, "blocked");
      const blockedInputs = (await trace()).filter(row => row.frame?.type === "user").slice(blockedFrames);
      assert.equal(blockedInputs.length, 1, `no second goal clear lands above the person's message: ${JSON.stringify(blockedInputs)}`);
      assert.match(blockedInputs[0].frame.message.content, /Explain the blocker without resuming[\s\S]*goal is blocked, not cleared/u);
      await service.updateAgentGoal("test", { ...options, ...blocked.goal, threadId: blocked.threadId, action: "resume" });
      assert.equal((await service.readAgentGoal("test", options)).goal.status, "active");
      const resumedBlocked = await goalFacade.readGoal();
      await goalFacade.updateGoal({ action: "cancel", expectedSegmentId: resumedBlocked.target.segmentId,
        expectedGoalId: resumedBlocked.goal.id, messageId: "before-block-on-goal" });
      requireGoalRequest = true;
      service.configureAssistantRuntime({ resolveAssistantUser: async () => null });
      await startGoal({ action: "set", objective: "BLOCK_ON_GOAL", messageId: "block-on-goal",
        expectedSegmentId: resumedBlocked.target.segmentId }, { canonical: true });
      const goalToolDeadline = Date.now() + 5000;
      let goalToolCall;
      while (!goalToolCall || goalToolCall.status === "running") {
        goalToolCall = (await store.readConversationLog("test")).flatMap(turn => turn.metadata.applicationTools || [])
          .find(call => call.id.endsWith("self-block-goal-execute"));
        if (Date.now() >= goalToolDeadline) assert.fail(JSON.stringify({ goalToolCall, frames: (await trace()).slice(-5) }));
        if (!goalToolCall || goalToolCall.status === "running") await new Promise(resolve => setTimeout(resolve, 10));
      }
      assert.equal(goalToolCall.result.ok, true, JSON.stringify(goalToolCall));
      assert.equal((await service.readAgentGoal("test", options)).goal.status, "blocked",
        "The goal command retains fresh request authority even without a signed-in runtime actor or intervening user message");
      await drainsAfterStandingDown("A Block during the goal's own turn stands Claude's goal checker down, then drains");
      // The owner saves a different main AI while this project is closed. Once
      // it opens again, nothing changes until the goal would continue: Resume
      // then cancels it through Cancel goal and tells the chat why.
      const routing = createAssistantRoutingStore({ systemRoot: path.join(f.root, "system") });
      const savedRouting = await routing.read();
      const nextMainAi = { ...savedRouting.owner.senior, modelId: `${savedRouting.owner.senior.modelId}-next` };
      await service.close();
      await routing.write({ owner: { ...savedRouting.owner, senior: nextMainAi, junior: nextMainAi },
        nonOwner: savedRouting.nonOwner }, savedRouting.revision);
      service = createService();
      const reopened = await service.readAgentGoal("test", options);
      assert.equal(reopened.goal.status, "blocked", "opening the project cancels nothing by itself");
      const framesBeforeResume = (await trace()).filter(row => row.frame?.type === "user").length;
      const resumed = await service.updateAgentGoal("test", { ...options, ...reopened.goal, threadId: reopened.threadId, action: "resume" });
      assert.equal(resumed.code, "vibe64_goal_main_ai_changed", JSON.stringify(resumed));
      const afterSwitch = await service.readAgentGoal("test", options);
      assert.ok(!afterSwitch.goal || ["complete", "completed"].includes(afterSwitch.goal.status), JSON.stringify(afterSwitch));
      assert.equal(JSON.parse((await store.readSession("test")).metadata.assistant_goal_intent).active, false,
        "a cancelled goal is never resumed after restart");
      assert.equal(JSON.parse((await store.readSession("test")).metadata.assistant_routing_goal).status, "complete");
      const resumeFrames = (await trace()).filter(row => row.frame?.type === "user").slice(framesBeforeResume);
      assert.ok(resumeFrames.length && resumeFrames.every(row => row.frame.message.content === "/goal clear"),
        `the goal runs no turn on the old main AI: ${JSON.stringify(resumeFrames)}`);
      const notices = (await store.readConversationLog("test"))
        .filter(turn => JSON.stringify(turn).includes("Goal cancelled because the main AI changed"));
      assert.equal(notices.length, 1, JSON.stringify(notices));

    }
  });
});


test("Claude native status frames preserve forwarding before usage and goal publication", async (t) => {
  const f = await fixture(t);
  const events = [];
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const provider = createClaudeSessionAgentProvider({ ...f.providerOptions,
    async publishSessionChanged(_id, event) {
      if (["claude-goal", "claude-plan-usage"].includes(event.reason)) events.push(["published", event.reason]);
    }
  });
  t.after(() => release.resolve());
  const context = { ...f.context, async onEvent(event) {
    if (event.type !== "provider-event") return;
    events.push(["forwarded", event]);
    if (event.event.type === "rate_limit_event") {
      entered.resolve();
      await release.promise;
    }
  } };
  const sent = await provider.sendMessage(context, { message: "Hello", messageId: "status-order" });
  const native = f.processes[0];
  let usageReads = 0;
  native.client.request = async request => {
    assert.equal(request.subtype, "get_usage");
    usageReads++;
    return claudeEndpointUsage;
  };
  await provider.readPlanUsage(context);
  await provider.readPlanUsage(context);
  assert.equal(usageReads, 1);
  events.length = 0;
  const usageFrame = { type: "rate_limit_event", session_id: sent.thread.id };
  const received = native.options.onEvent(usageFrame);
  await entered.promise;
  const forwarded = frame => ({ type: "provider-event", event: frame, providerId: "claude",
    threadId: sent.thread.id, turnId: sent.turn.id });
  assert.deepEqual(events, [["forwarded", forwarded(usageFrame)]]);
  await provider.readPlanUsage(context);
  assert.equal(usageReads, 1, "forwarding completes before the cached usage is invalidated");
  release.resolve();
  await received;
  assert.deepEqual(events, [["forwarded", forwarded(usageFrame)], ["published", "claude-plan-usage"]]);
  await provider.readPlanUsage(context);
  assert.equal(usageReads, 2);

  events.length = 0;
  const goalFrame = { type: "active_goal", session_id: sent.thread.id };
  await native.options.onEvent(goalFrame);
  assert.deepEqual(events, [["forwarded", forwarded(goalFrame)], ["published", "claude-goal"]]);
  await provider.readPlanUsage(context);
  assert.equal(usageReads, 2, "a goal update does not invalidate account usage");
  assert.equal(f.processes.length, 1);
});

test("restored Claude detached facade awaits the original profile event before starting native work", async (t) => {
  const f = await fixture(t);
  f.context.assistantSelection = { ...f.context.assistantSelection, modelId: "haiku", variantId: "" };
  const profile = await f.provider.resolveExecutionProfile(f.context, { profileId: "helper", workloadId: "commit_title" });
  const catalogueProcesses = [...f.processes];
  assert.equal(catalogueProcesses.length, 1);
  assert.equal(catalogueProcesses[0].stopped, true);
  assert.equal(catalogueProcesses[0].options.toolFree, true);
  assert.equal(catalogueProcesses[0].lastInput, undefined);
  let release;
  let entered;
  const held = new Promise(resolve => { release = resolve; });
  const eventEntered = new Promise(resolve => { entered = resolve; });
  f.context.onEvent = async event => {
    if (event.type !== "execution-profile") return;
    assert.equal(event.type, "execution-profile");
    assert.deepEqual(event.executionProfile, profile);
    assert.deepEqual(f.processes, catalogueProcesses, "Audit must finish before any conversation process starts.");
    entered();
    await held;
  };
  f.behavior.afterSend = native => native.options.onEvent({ type: "result", subtype: "success", result: "Bounded title", uuid: "title" });
  const running = f.provider.runDetachedChatTurn(f.context, { prompt: "Write the bounded title.", executionProfile: profile });
  await eventEntered;
  assert.deepEqual(f.processes, catalogueProcesses, "Audit must finish before any conversation process starts.");
  release();
  const result = await running;
  assert.equal(result.text, "Bounded title");
  assert.deepEqual(result.executionProfile, profile);
  assert.equal(f.processes.length, catalogueProcesses.length + 1);
  const beforeRejection = f.processes.length;
  f.context.onEvent = async () => { throw new Error("Controlled audit rejection."); };
  await assert.rejects(f.provider.streamDetachedChatTurn(f.context, { prompt: "Must not start native work.", executionProfile: profile }),
    /Controlled audit rejection/);
  assert.equal(f.processes.length, beforeRejection);
});

test("Claude Main preserves split native output identity through canonical storage and restart", async (t) => {
  const f = await fixture(t);
  const store = f.context.runtime.store;
  await f.provider.sendMessage(f.context, { message: "Explain", messageId: "output-owner-request" });
  const event = f.processes[0].options.onEvent;
  await event({ type: "stream_event", event: { type: "message_start", message: { id: "same-api-message" } } });
  for (const [index, block] of [
    { type: "thinking", thinking: "The reasoning." }, { type: "text", text: "The answer." }
  ].entries()) {
    await event({ type: "stream_event", event: { type: "content_block_start", index, content_block: { type: block.type } } });
    await event({ type: "stream_event", event: { type: "content_block_delta", index,
      delta: block.type === "thinking" ? { thinking: block.thinking } : { text: block.text } } });
    if (block.type === "text") {
      const live = store.readConversationStream("test").messages;
      assert.equal(live.length, 1);
      assert.equal(live[0].messageId, "claude_same-api-message_1");
      assert.equal(live[0].outputId, "claude_same-api-message_1");
      assert.equal(live[0].text, "The answer.");
    }
    // Native saved frames can precede block retirement; their local index is zero.
    await event({ type: "assistant", uuid: `saved-block-${index}`,
      message: { id: "same-api-message", content: [block] } });
    if (block.type === "text") {
      await event({ type: "stream_event", event: { type: "content_block_stop", index } });
      assert.equal(store.readConversationStream("test").messages[0].text, "The answer.",
        "The partial stays visible until Claude identifies the message role");
      await event({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" } } });
    }
    const saved = f.written.at(-1);
    assert.equal(saved.messageId, `claude_saved-block-${index}_0`);
    assert.equal(saved.outputId, `claude_same-api-message_${index}`);
    assert.deepEqual(store.readConversationStream("test").messages, [],
      "Saving the exact output retires its partial");
    if (block.type === "thinking") await event({ type: "stream_event", event: { type: "content_block_stop", index } });
  }
  await event({ type: "result", subtype: "success", result: "The answer.", uuid: "output-owner-result" });
  await (await f.open()).wait();
  const rows = await store.readConversationLog("test");
  assert.deepEqual(rows.flatMap(turn => turn.messages).filter(message => message.role !== "user")
    .map(({ messageId, outputId, role, text }) => ({ messageId, outputId, role, text })), [
    { messageId: "claude_saved-block-0_0", outputId: "claude_same-api-message_0", role: "thinking", text: "The reasoning." },
    { messageId: "claude_saved-block-1_0", outputId: "claude_same-api-message_1", role: "assistant", text: "The answer." }
  ]);
  assert.equal((await f.provider.sessionState(f.context)).turn.active, false);
  const reopened = createVibe64SessionStore({ projectContextRoot: f.root,
    projectRuntimeRoot: path.join(f.root, "fixture-runtime") });
  assert.deepEqual(await reopened.readConversationLog("test"), rows,
    "Restart reads the original canonical rows without rewriting message or output identity");
});

test("Claude Main does not guess a live output from ambiguous native blocks", async (t) => {
  const f = await fixture(t);
  const store = f.context.runtime.store;
  await f.provider.sendMessage(f.context, { message: "Explain", messageId: "ambiguous-output-request" });
  const event = f.processes[0].options.onEvent;
  await event({ type: "stream_event", event: { type: "message_start", message: { id: "ambiguous-api" } } });
  for (const index of [3, 4]) {
    await event({ type: "stream_event", event: { type: "content_block_start", index,
      content_block: { type: "text", text: "" } } });
    await event({ type: "stream_event", event: { type: "content_block_delta", index, delta: { text: `Partial ${index}` } } });
  }
  const live = store.readConversationStream("test");
  assert.equal(live.messages.length, 2);
  await event({ type: "assistant", uuid: "ambiguous-saved",
    message: { id: "ambiguous-api", content: [{ type: "text", text: "Complete" }] } });
  await event({ type: "stream_event", event: { type: "message_delta", delta: { stop_reason: "end_turn" } } });
  const saved = f.written.at(-1);
  assert.equal(saved.messageId, "claude_ambiguous-saved_0");
  assert.equal(saved.outputId, saved.messageId, "Only the actual saved native identity is available");
  assert.deepEqual(store.readConversationStream("test").messages, live.messages,
    "A saved local index must not retire either uncorrelated live block");
  await f.provider.interruptTurn(f.context);
  assert.deepEqual(store.readConversationStream("test").messages, []);
});

test("Claude Main result-only output retains native identity and interrupted partials remain unsaved", async (t) => {
  const f = await fixture(t);
  const store = f.context.runtime.store;
  await f.provider.sendMessage(f.context, { message: "Explain", messageId: "result-output-request" });
  await f.processes[0].options.onEvent({ type: "result", subtype: "success", result: "Only result.", uuid: "native-result" });
  const saved = f.written.at(-1);
  assert.equal(saved.messageId, "claude_native-result_result");
  assert.equal(saved.outputId, saved.messageId);
  assert.equal(saved.text, "Only result.");
  await f.provider.sendMessage(f.context, { message: "Continue", messageId: "partial-output-request" });
  const event = f.processes.at(-1).options.onEvent;
  await event({ type: "stream_event", event: { type: "message_start", message: { id: "canceled-output" } } });
  await event({ type: "stream_event", event: { type: "content_block_start", index: 0,
    content_block: { type: "text", text: "" } } });
  await event({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { text: "Unfinished" } } });
  assert.equal(store.readConversationStream("test").messages[0].text, "Unfinished");
  await f.provider.interruptTurn(f.context);
  const answers = (await store.readConversationLog("test")).flatMap(turn => turn.messages)
    .filter(message => message.role === "assistant");
  assert.deepEqual(answers.map(({ messageId, outputId, text }) => ({ messageId, outputId, text })), [
    { messageId: "claude_native-result_result", outputId: "claude_native-result_result", text: "Only result." }
  ]);
  assert.deepEqual(store.readConversationStream("test").messages, []);
});


// This receipt-only companion uses the original Main manager, supplied native
// store, canonical writer/publication and native result event. Claude teaching
// remains disabled in the Main binding until command/tool custody is composed.
test("Claude original Main writer returns exact canonical final proof without enabling teaching", async t => {
  const f = await fixture(t);
  await f.provider.sendMessage(f.context, { message: "Explain", messageId: "receipt-owner-request" });
  const binding = await createSessionConversationBinding(f.provider, f.context.sessionId, f.context);
  const owner = binding.native.owner;
  const entry = [...owner.entries.values()].find(entry => entry.main && entry.context.sessionId === f.context.sessionId);
  assert.equal(Object.hasOwn(binding, "applicationTools"), false);
  assert.equal(owner.readFinalAssistantResult(entry.context.key, entry.id, entry.turn.id), null);
  await f.processes[0].options.onEvent({ type: "result", session_id: entry.id,
    subtype: "success", result: "Canonical answer", uuid: "receipt-native-result" });
  await (await f.open()).wait();
  const receipt = owner.readFinalAssistantResult(entry.context.key, entry.id, entry.turn.id);
  const rows = await f.context.runtime.store.readConversationLog(f.context.sessionId);
  const canonical = rows.find(turn => turn.messages.some(message => message.messageId === "claude_receipt-native-result_result"));
  assert.deepEqual(receipt.conversationTurn, canonical);
  assert.equal(receipt.text, "Canonical answer");
  assert.equal(receipt.itemId, "claude_receipt-native-result_result");
  assert.equal(receipt.outputId, receipt.itemId);
  assert.equal(receipt.threadId, entry.id);
  assert.equal(receipt.turnId, entry.turn.id);
  assert.equal(entry.turn.active, false);
  assert.equal(f.checkpoints.length > 0, true, "Original source checkpoint still runs");
  await f.provider.closeProject();
  assert.equal(owner.readFinalAssistantResult(entry.context.key, entry.id, entry.turn.id), null);
});


// Uses the same original bound Main fixture, native process/ACK, actual supplied
// Store, Core catalogue and Training question/progress owners. Its server context
// grant is composed here; it does not claim HTTP/browser/account acceptance.

// Exercise the original Public wrapper, including its early host-owned ID.
test("Claude managed wrapper lends one startup cleanup while initialization is pending", async (t) => {
  const { stopVibe64Execution } = await import("@local/vibe64-execution/server");
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-claude-startup-receipt-"));
  const command = path.join(root, "claude-fixture");
  await writeFile(command, `#!/usr/bin/env node
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'control_request') process.stdout.write(JSON.stringify({
    type: 'system', subtype: 'startup-wait'
  }) + '\\n');
});
`, { mode: 0o700 });
  const initializing = Promise.withResolvers();
  const starts = [];
  const stops = [];
  let starting;
  t.after(async () => {
    if (typeof starts[1]?.stop === "function") await starts[1].stop();
    else if (starts.length) await stopVibe64Execution(starts[0].id);
    await starting?.catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  starting = createClaudeCodeProcess({ env: fixtureEnv(), logger: silentLogger, command, workdir: root, credentialHome: { home: root },
    async stopExecution(id, options) {
      stops.push(id);
      return stopVibe64Execution(id, options);
    },
    onStarted(id, stop) { starts.push({ id, stop }); },
    onEvent(event) { if (event.subtype === "startup-wait") initializing.resolve(); }
  });
  starting.catch(() => {});
  await Promise.race([initializing.promise, starting]);
  assert.equal(starts.length, 2);
  assert.equal(starts[0].id, starts[1].id);
  assert.equal(starts[0].stop, undefined, "early ID custody remains before factory initialization");
  assert.equal(typeof starts[1].stop, "function");
  assert.equal((await starts[1].stop()).scopeEmpty, true);
  await assert.rejects(starting, error => error.executionId === starts[0].id && error.stopProof?.scopeEmpty === true);
  assert.deepEqual(stops, [starts[0].id], "startup failure and cancellation join one private cleanup");
});

test("Claude records one execution when the managed wrapper later lends its startup cleanup", async (t) => {
  const f = await fixture(t);
  const metadataWrites = [];
  const write = f.context.runtime.store.writeMetadataValue;
  f.context.runtime.store.writeMetadataValue = async (...args) => {
    metadataWrites.push(args);
    return write(...args);
  };
  const provider = createClaudeSessionAgentProvider({ ...f.providerOptions, async createProcess(options) {
    const native = await f.providerOptions.createProcess(options);
    await options.onStarted(native.executionId);
    const writes = metadataWrites.length;
    assert.ok(metadataWrites.some(([, , value]) => {
      try { return JSON.parse(value)?.executionId === native.executionId; }
      catch { return false; }
    }), "early execution custody is persisted before the cleanup receipt arrives");
    await options.onStarted(native.executionId, () => native.stop());
    assert.equal(metadataWrites.length, writes, "lending cleanup does not write the same execution again");
    return native;
  } });
  await provider.sendMessage(f.context, { message: "Go", messageId: "receipt-once" });
  assert.equal(f.processes[0].lastInput.messageId, nativeMessageId("receipt-once"));
});


test("Claude delayed practice events retain only original control after admission callback ends", async (t) => {
  const { currentProjectRequestContext, assertProjectEffectAdmission } =
    await import("../../packages/vibe64-core/src/server/projectRequestContext.js");
  const { runWithPracticeProjectContext, currentPracticeProjectScope } = await import("../../packages/vibe64-core/src/server/practiceContext.js");
  const f = await fixture(t);
  const owner = {};
  const practice = { access: "write", slug: "training-test", vibe64User: { uid: 42 },
    training: { attemptId: "exact-attempt", pin: { lesson: "exact-pin" } } };
  const release = Promise.withResolvers();
  let delayed;
  let expired;
  let admitted;
  let canonical;
  const observed = [];
  const provider = createClaudeSessionAgentProvider({ ...f.providerOptions,
    async publishSessionChanged() {
      const scope = currentPracticeProjectScope(owner);
      if (!scope) return;
      observed.push(scope);
      assert.equal(currentProjectRequestContext().vibe64User.uid, 42);
      assert.deepEqual(scope.training, practice.training);
      if (scope.access === "control") assert.throws(assertProjectEffectAdmission, { code: "vibe64_practice_effect_admission_required" });
    }
  });
  f.behavior.afterSend = native => {
    delayed = release.promise.then(async () => {
      await native.options.onEvent({ type: "assistant", uuid: "late-answer", message: { id: "late-answer", content: [{ type: "text", text: "Preserved answer." }] } });
      await native.options.onEvent({ type: "result", subtype: "success", result: "Preserved answer." });
    });
    delayed.catch(() => {});
  };
  await runWithPracticeProjectContext(owner, practice, async () => {
    expired = currentProjectRequestContext();
    canonical = await provider.open(f.context);
    admitted = await provider.sendMessage(f.context, { message: "Go", messageId: "practice-late-final" });
  });
  await assert.rejects(() => runWithProjectRequestContext(expired, async () => currentProjectRequestContext()), { code: "vibe64_practice_scope_expired" });
  release.resolve();
  await delayed;
  await canonical.wait();
  const state = await provider.sessionState(f.context);
  assert.equal(state.thread.id, admitted.thread.id);
  assert.equal(state.turn.active, false);
  assert.equal(state.turn.state, "completed");
  assert.ok(observed.some(scope => scope.access === "control"));
  assert.equal(f.written.filter(message => message.role === "user").length, 1);
  assert.equal(f.written.find(message => message.role === "assistant").text, "Preserved answer.");
});

test("a tool call in a follow-up turn runs under no request: not the send that started Claude's process, nor a page's read of the session since", async (t) => {
  const f = await fixture(t);
  const seen = [];
  const provider = createClaudeSessionAgentProvider({ ...f.providerOptions,
    async publishSessionChanged() { seen.push(currentProjectActionRequestMeta()?.request?.method || "no request"); }
  });
  const project = { slug: "claude-fixture", projectRuntimeRoot: path.join(f.root, "fixture-runtime") };
  const asRequest = (method, operation) => runWithProjectRequestContext(project, operation,
    { requestMeta: { request: { method, routeOptions: { url: "/api/app/:slug/vibe64/sessions/:sessionId" } } } });
  // The person's send starts Claude's process; its turn ends.
  await asRequest("POST", async () => {
    await provider.open(f.context);
    await provider.sendMessage(f.context, { message: "Build it", messageId: "person-send" });
  });
  const native = f.processes.at(-1);
  await native.options.onEvent({ type: "result", subtype: "success", result: "Built." });
  // Vibe64's follow-up turn, which no request sends; a page reads the session while it runs.
  await runWithProjectRequestContext(project, () => provider.sendMessage(f.context, { message: "Review it", messageId: "follow-up" }),
    { requestMeta: null });
  await asRequest("GET", () => provider.sessionState(f.context));
  seen.length = 0;
  // The follow-up's tool call and its end reach Vibe64 while that read's request is the current one.
  await asRequest("GET", async () => {
    await native.options.onEvent({ type: "assistant", uuid: "tool-call", message: { id: "tool-call", content: [
      { type: "tool_use", id: "tool-1", name: "Bash", input: { command: "vibe64-helper session status" } }] } });
    await native.options.onEvent({ type: "result", subtype: "success", result: "Reviewed." });
  });
  assert.ok(seen.length > 0, "the tool call and the turn's end were published");
  assert.deepEqual([...new Set(seen)], ["no request"]);
});

test("Claude delayed practice failure proves native stop then publishes original inactive owner", async (t) => {
  const { assertProjectEffectAdmission } = await import("../../packages/vibe64-core/src/server/projectRequestContext.js");
  const { runWithPracticeProjectContext, currentPracticeProjectScope } = await import("../../packages/vibe64-core/src/server/practiceContext.js");
  const f = await fixture(t);
  const owner = {};
  const practice = { access: "write", slug: "training-test", vibe64User: { uid: 42 },
    training: { attemptId: "exact-attempt", pin: { lesson: "exact-pin" } } };
  const release = Promise.withResolvers();
  let delayed;
  let admitted;
  let canonical;
  let observedIdle = false;
  const provider = createClaudeSessionAgentProvider({ ...f.providerOptions,
    async publishSessionChanged(_id, event) {
      const scope = currentPracticeProjectScope(owner);
      if (!scope) return;
      assert.deepEqual(scope.training, practice.training);
      if (event.reason === "claude-stream-turn-idle") {
        assert.equal(scope.access, "control");
        assert.throws(assertProjectEffectAdmission, { code: "vibe64_practice_effect_admission_required" });
        assert.equal(f.processes[0].stopped, true);
        observedIdle = true;
      }
    }
  });
  f.behavior.afterSend = native => {
    delayed = release.promise.then(() => native.options.onFailure(new Error("Broken practice stream")));
    delayed.catch(() => {});
  };
  await runWithPracticeProjectContext(owner, practice, async () => {
    canonical = await provider.open(f.context);
    admitted = await provider.sendMessage(f.context, { message: "Go", messageId: "practice-late-failure" });
  });
  release.resolve();
  await delayed;
  await canonical.wait();
  const state = await provider.sessionState(f.context);
  assert.equal(state.thread.id, admitted.thread.id);
  assert.equal(f.processes[0].stopped, true);
  assert.equal(state.turn.active, false);
  assert.equal(state.turn.state, "interrupted");
  assert.equal(state.turn.error, "Broken practice stream");
  assert.equal(observedIdle, true);
});


test("Claude successful startup diagnostics distinguish launch from initialization and warn only when slow", async (t) => {
  const { runVibe64Command } = await import("@local/vibe64-execution/server");
  for (const [elapsed, level] of [[5_000, "warn"], [5_001, "warn"], [5_001, "debug"]]) await t.test(`${elapsed}ms ${level}`, async t => {
    const root = await mkdtemp(path.join(os.tmpdir(), "v64-claude-startup-timing-"));
    const command = path.join(root, "claude-fixture");
    await writeFile(command, `#!/usr/bin/env node
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type !== 'control_request') return;
  process.stderr.write('private startup output\\n');
  process.stdout.write(JSON.stringify({ type: 'control_response', response: {
    subtype: 'success', request_id: frame.request_id, response: { privateValue: 'private response' }
  } }) + '\\n');
});
`, { mode: 0o700 });
    let clock = 100_000;
    t.mock.method(Date, "now", () => clock);
    const diagnostics = [];
    let native;
    t.after(async () => {
      await native?.stop();
      await rm(root, { recursive: true, force: true });
    });
    native = await createClaudeCodeProcess({ command, workdir: root, credentialHome: { home: root }, accountQuery: "catalogue",
      env: fixtureEnv({ ANTHROPIC_API_KEY: "private-credential" }),
      async commandRunner(input) {
        const result = await runVibe64Command(input);
        clock += 2_000;
        return result;
      },
      logger: { level, ...Object.fromEntries(["info", "warn"].map(logLevel => [logLevel, fields => {
        diagnostics.push({ level: logLevel, ...fields });
        if (fields.stage === "stream_ready") clock += elapsed - 2_000;
      }])) }
    });
    assert.deepEqual(diagnostics.map(event => event.stage), ["starting", "stream_ready",
      "initialize_requested", "initialize_written", "initialize_response_received", "initialized"]);
    const completed = diagnostics.at(-1);
    assert.equal(completed.durationMs, elapsed);
    assert.equal(completed.streamReadyMs, 2_000);
    assert.equal(completed.initializationMs, elapsed - 2_000);
    assert.equal(completed.executionId, native.executionId);
    assert.ok(diagnostics.every(event => level === "debug"
      ? event.accountQuery === "catalogue" : !Object.hasOwn(event, "accountQuery")));
    assert.equal(completed.level, elapsed > 5_000 ? "warn" : "info");
    assert.equal(diagnostics.filter(event => event.level === "warn").length, elapsed > 5_000 ? 1 : 0);
    assert.doesNotMatch(JSON.stringify(diagnostics), /private startup output|private response|private-credential/);
  });
});

test("Claude startup failure preserves bounded redacted stderr before verified cleanup", async (t) => {
  const { runVibe64Command, stopVibe64Execution } = await import("@local/vibe64-execution/server");
  const root = await mkdtemp(path.join(os.tmpdir(), "v64-claude-startup-stderr-"));
  const command = path.join(root, "claude-fixture");
  await writeFile(command, `#!/usr/bin/env node
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type !== 'control_request') return;
  const secret = process.env.ANTHROPIC_API_KEY;
  const ending = '\\nstartup diagnostic marker\\nAPI_TOKEN=assignment-secret\\nBearer bearer-secret\\n' + secret + '\\n';
  const boundary = secret.slice(10);
  require('node:fs').writeSync(2, 'old-prefix\\n' + 'z'.repeat(70 * 1024) + secret + '\\n' +
    'x'.repeat(64 * 1024 - boundary.length - 1 - ending.length) + ending);
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'startup-wait',
    stdoutOnly: 'stdout must not be preserved' }) + '\\n');
});
`, { mode: 0o700 });
  const initialized = Promise.withResolvers();
  const starts = [];
  const stops = [];
  const diagnostics = [];
  let logPath;
  let starting;
  t.after(async () => {
    if (typeof starts[1]?.stop === "function") await starts[1].stop();
    else if (starts.length) await stopVibe64Execution(starts[0].id);
    await starting?.catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  starting = createClaudeCodeProcess({ command, workdir: root, credentialHome: { home: root },
    logger: { info: fields => diagnostics.push(fields), warn: fields => diagnostics.push(fields) },
    env: fixtureEnv({ ANTHROPIC_API_KEY: "bare-fixture-credential" }),
    commandRunner(input) { logPath = input.logPath; return runVibe64Command(input); },
    async stopExecution(id, options) {
      stops.push(id);
      const output = await readFile(logPath);
      assert.ok(output.toString().includes("startup diagnostic marker"));
      assert.ok(output.subarray(-64 * 1024).toString().startsWith("bare-fixture-credential".slice(10)),
        "the real bounded reader begins inside the supplied credential");
      return stopVibe64Execution(id, options);
    },
    onStarted(id, stop) { starts.push({ id, stop }); },
    onEvent(event) { if (event.subtype === "startup-wait") initialized.resolve(); }
  });
  starting.catch(() => {});
  await Promise.race([initialized.promise, starting]);
  assert.equal((await starts[1].stop()).scopeEmpty, true);
  await assert.rejects(starting, error => {
    assert.equal(error.message, "Claude connection was closed.");
    assert.equal(error.executionId, starts[0].id);
    assert.equal(error.stopProof.scopeEmpty, true);
    const failure = diagnostics.find(event => event.stage === "failed");
    assert.equal(failure.executionId, starts[0].id);
    assert.equal(failure.scopeEmpty, true);
    assert.ok(failure.durationMs >= 0);
    assert.match(failure.nativeStartupStderr, /startup diagnostic marker/);
    assert.doesNotMatch(JSON.stringify(diagnostics), /assignment-secret|bearer-secret|bare-fixture-credential|stdout must not be preserved/);
    assert.ok(error.nativeStartupStderr.includes("startup diagnostic marker"));
    assert.ok(error.nativeStartupStderr.includes("[redacted]"));
    assert.ok(error.nativeStartupStderr.length <= 64 * 1024);
    for (const absent of ["old-prefix", "assignment-secret", "bearer-secret",
      "bare-fixture-credential", "bare-fixture-credential".slice(10), "stdout must not be preserved"]) {
      assert.equal(error.nativeStartupStderr.includes(absent), false);
    }
    assert.equal(Object.keys(error).includes("nativeStartupStderr"), false);
    return true;
  });
  await assert.rejects(readFile(logPath), { code: "ENOENT" });
  assert.deepEqual(stops, [starts[0].id], "diagnostic capture keeps the original single cleanup");
});


// Compose the real supplied Claude owner and common accepted-request lifetime.
// No reader is mocked to accept current:true after native settlement.


test("Main transfer budget uses Claude's current context and reserves the request and working space", async t => {
  const f = await fixture(t);
  const binding = await createSessionConversationBinding(f.provider, f.context.sessionId, f.context);
  const signal = new AbortController().signal;
  const options = { context: f.context, input: { message: "Continue" }, handover: "", signal, setPhase: async () => {} };
  const before = await binding.maximumHistoryBytes(options);
  assert.equal(before, 967_000 - 1000 - 48_350 - 8 - 2 - 4096);
  assert.equal(f.processes.length, 1);
  assert.equal(f.processes[0].lastInput, undefined, "Budget inspection must not submit a request");
  f.behavior.contextUsage = { totalTokens: 20_000, maxTokens: 200_000, autoCompactThreshold: 167_000, model: "haiku" };
  const after = await binding.maximumHistoryBytes(options);
  assert.equal(after, 167_000 - 20_000 - 32_768 - 8 - 2 - 4096);
  assert.equal(f.processes.length, 1, "Repeated inspection reuses the original native owner");
  assert.ok(after < before);
});

test("Main transfer budget summarises a nearly full Claude context before sizing history", async t => {
  const f = await fixture(t);
  const binding = await createSessionConversationBinding(f.provider, f.context.sessionId, f.context);
  const options = { context: f.context, input: { message: "Continue" }, handover: "", signal: new AbortController().signal,
    setPhase: async () => {} };
  f.behavior.contextUsage = { totalTokens: 946_000, maxTokens: 1_000_000, autoCompactThreshold: 967_000, model: "opus" };
  f.behavior.afterSend = async (native, message) => {
    assert.equal(message, "/compact");
    f.behavior.contextUsage = { ...f.behavior.contextUsage, totalTokens: 40_000 };
    await native.options.onEvent({ type: "result", subtype: "success", result: "", local_command: "compact",
      user_message_uuid: native.lastInput.messageId, session_id: native.options.sessionId });
  };
  const phases = [];
  assert.equal(await binding.maximumHistoryBytes({ ...options, setPhase: async phase => phases.push(phase) }),
    967_000 - 40_000 - 48_350 - 8 - 2 - 4096);
  assert.equal(f.processes[0].lastInput.message, "/compact");
  assert.deepEqual(phases, ["compacting", "preparing"], "the wait is shown while Claude summarises");

  f.behavior.contextUsage = { totalTokens: 946_000, maxTokens: 1_000_000, autoCompactThreshold: 967_000, model: "opus" };
  f.behavior.afterSend = async native => native.options.onEvent({ type: "result", subtype: "error_during_execution", is_error: true,
    local_command: "compact", user_message_uuid: native.lastInput.messageId, session_id: native.options.sessionId });
  await assert.rejects(binding.maximumHistoryBytes(options), error => error.code === "vibe64_assistant_context_full" &&
    error.statusCode === 409 && /could not be summarised automatically/u.test(error.message));

  f.behavior.afterSend = async native => native.options.onEvent({ type: "result", subtype: "success", result: "",
    local_command: "compact", user_message_uuid: native.lastInput.messageId, session_id: native.options.sessionId });
  await assert.rejects(binding.maximumHistoryBytes(options), error => error.code === "vibe64_assistant_context_full" &&
    error.statusCode === 409 && /too full/u.test(error.message), "a summary that frees too little stays a readable refusal");
});

test("Main transfer budget lets a message join a working, nearly full Claude without summarising", async t => {
  const f = await fixture(t);
  const binding = await createSessionConversationBinding(f.provider, f.context.sessionId, f.context);
  const options = { context: f.context, input: { message: "Also check the footer" }, handover: "",
    signal: new AbortController().signal, setPhase: async () => {} };
  await f.provider.sendMessage(f.context, { message: "Work", messageId: "busy-work" });
  f.behavior.contextUsage = { totalTokens: 966_000, maxTokens: 1_000_000, autoCompactThreshold: 967_000, model: "opus" };
  assert.equal(await binding.maximumHistoryBytes(options), 1024);
  assert.notEqual(f.processes[0].lastInput.message, "/compact", "a working turn is never sent /compact");
});


for (const smallWindow of [false, true]) test(`Main Claude switching retains complete visible history within its actual budget, smallWindow=${smallWindow}`, async t => {
  const f = await fixture(t);
  await f.context.runtime.store.writeMetadataValue("test", "agent_briefing_delivered", "yes");
  f.context.runtime.renderPrompt = async () => {
    assert.fail("Provider switching must not send transferred history through the already-delivered Genesis opening prompt");
  };
  if (smallWindow) f.behavior.contextUsage = { totalTokens: 1000, maxTokens: 200_000, autoCompactThreshold: 167_000, model: "haiku" };
  const store = f.context.runtime.store;
  const texts = [];
  for (let index = 0; index < 40; index++) {
    const user = `Question ${index}: ` + "x".repeat(2400);
    const answer = `Answer ${index}: ` + "y".repeat(2400);
    texts.push(user, answer);
    await store.writeConversationUserMessage("test", { messageId: `previous-user-${index}`, text: user });
    await store.writeConversationThinkingMessage("test", { messageId: `private-thinking-${index}`, text: "REASONING MUST NOT TRANSFER" });
    await store.writeConversationAssistantMessage("test", { messageId: `previous-answer-${index}`, text: answer });
  }
  await store.writeMetadataValue("test", "assistant_changeover", JSON.stringify({ lastEngine: "codex", engines: { codex: { seen: {} } } }));
  const before = await store.readConversationLog("test");
  const sent = await f.provider.sendMessage(f.context, { messageId: "switch-to-claude", message: "Continue this work." });
  assert.equal(sent.ok, true, sent.error);
  const prompt = f.processes[0].lastInput.message;
  const history = JSON.parse(prompt.split("\n").find(line => line.startsWith('{"messages":[')));
  assert.equal(prompt.includes("REASONING MUST NOT TRANSFER"), false);
  assert.equal(history.messages.length > 30, true);
  assert.deepEqual(history.messages.map(message => message.text), texts.slice(-history.messages.length));
  assert.equal(history.messages.length === 80, !smallWindow);
  assert.deepEqual((await store.readConversationLog("test")).slice(0, before.length), before, "The original saved conversation is unchanged");
  assert.equal(f.processes.length, 1);
});

test("Remove AI stops Claude without reopening an archived session's saved conversation", async (t) => {
  const f = await fixture(t);
  await f.provider.sendMessage(f.context, { message: "Work", messageId: "before-archive" });
  // A closed session whose source was then removed: its saved record no longer has a workspace.
  assert.equal((await f.provider.closeSession(f.context)).ok, true);
  const { getSession, getSessionWithoutSource } = f.context.runtime;
  f.context.runtime.getSession = async () => ({ ...f.context.session, archived: true, status: "archived",
    metadata: { ...f.context.session.metadata, source_removed: "yes" } });
  f.context.runtime.getSessionWithoutSource = f.context.runtime.getSession;
  try {
    assert.equal((await f.provider.invalidateRuntimes({}, { provider: "claude", reason: "claude-auth-change" })).ok, true);
  } finally {
    f.context.runtime.getSession = getSession;
    f.context.runtime.getSessionWithoutSource = getSessionWithoutSource;
  }
});
