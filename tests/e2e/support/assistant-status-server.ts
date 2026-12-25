import type { Page } from "@playwright/test";
import { type IncomingMessage, type ServerResponse } from "node:http";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify from "fastify";
import type { Socket } from "socket.io";
import { WebSocket } from "ws";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createActionRouteScope, createCapabilityHttpRuntime } from "@jskit-ai/kernel/server/http";
import { EventProvider } from "@jskit-ai/kernel/server/runtime";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createCapabilityRuntime, defineProvider } from "@jskit-ai/kernel/shared/capabilities";
import { defineFeature } from "@jskit-ai/kernel/server/features";
import { RealtimeProvider } from "@jskit-ai/realtime/server/RealtimeProvider";
import { AssistantFeature } from "@jskit-ai/assistant-runtime/server";
import { createConversationRuntime, createConversationTranscript } from "@jskit-ai/assistant-core/server/conversation";
import { normalizeConversationTurn } from "@jskit-ai/assistant-core/shared/conversation";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { currentProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { requestBody, requestQuery, vibe64RouteHandler, vibe64RouteHttp } from "@local/vibe64-core/server/featureRoutes";
import { createSessionChangedPublisher, vibe64ProjectSessionsRoom, vibe64SessionViewersRoom } from "@local/vibe64-core/server/sessionRealtimeEvents";
import { PROJECT_WATCH } from "@local/vibe64-sessions/shared/project-watch";
import { createAssistantRoutingStore } from "@local/vibe64-core/server/assistantRoutingStore";
import { resolveVibe64AssistantSelection, serializeVibe64AssistantSelection } from "@local/vibe64-runtime/shared";
import { createVibe64SessionStore } from "@local/vibe64-runtime/server/sessionStore";
import { runVibe64AgentWriteExclusive } from "@local/vibe64-runtime/server/agentWriteLock";
import { createSessionActions } from "../../../packages/vibe64-sessions/src/server/sessionActions.js";
import { createTerminalActions } from "@local/vibe64-terminals/server/actions";
import { mainConversationId, temporaryConversationId } from "@local/vibe64-sessions/shared/conversation";
import { createMainBrowserConversations } from "../../../packages/vibe64-sessions/src/server/mainBrowserConversations.js";
import { withMainChatOperations } from "../../server/vibe64SessionsTestHelpers.js";
import { Vibe64ConversationsFeature } from "../../../packages/vibe64-sessions/src/server/Vibe64ConversationsFeature.js";
import { createSessionConversations } from "../../../packages/vibe64-terminals/src/server/sessionConversations.js";
import { createAiTaskActions } from "../../../packages/vibe64-ai-tasks/src/server/aiTaskActions.js";
import { registerRoutes as registerAiTaskRoutes } from "../../../packages/vibe64-ai-tasks/src/server/registerRoutes.js";
import { createAiTasksService } from "../../../packages/vibe64-ai-tasks/src/server/service.js";
import { createSessionAttachments } from "../../../packages/vibe64-terminals/src/server/sessionAttachments.js";
import { createSessionAgentManager } from "../../../packages/vibe64-terminals/src/server/agent/sessionAgentManager.js";
import { sessionAgentManagerDefaults } from "../../fixtures/sessionAgentManagerDefaults.js";
import { registerRoutes as registerTerminalRoutes } from "../../../packages/vibe64-terminals/src/server/registerRoutes.js";
import { createColleagueService } from "../../../packages/vibe64-colleague/src/server/service.js";
import { createColleagueActions } from "../../../packages/vibe64-colleague/src/server/colleagueActions.js";
import { nameColleague } from "../../../packages/vibe64-colleague/src/server/colleagueName.js";
import { createColleagueUsageKnowledge } from "../../../packages/vibe64-colleague/src/server/usageKnowledge.js";
import { NO_HOST_PANES } from "../../../packages/vibe64-colleague/src/shared/navigationPanes.js";
import { sourceMetadata } from "../../server/vibe64TestHelpers.js";
import {
  bootstrapPayload, currentAppPayload, directChatSessionPayload,
  readyProjectSelectionPayload, WORKSPACE_SLUG
} from "./base-shell-data.ts";
import { SHELL_READS } from "./shell-reads.ts";
// No Main chat send is held by these conversations' sessions.
const noHeldMessage = () => null;
// The reads every page's shell makes, answered as nothing to show.
const shellReads = new Map<string, unknown>(SHELL_READS);
// The app's build, read once per worker: every page load asks for the same few files, and the build does not change
// while the tests run. A file that could not be read is not kept, so the next request reads it again.
const builtFiles = new Map<string, Promise<Buffer>>();
function builtFile(asset: string) {
  if (!builtFiles.has(asset)) {
    const reading = readFile(path.join(process.env.VIBE64_STATUS_E2E_DIST || "dist", asset));
    builtFiles.set(asset, reading);
    reading.catch(() => builtFiles.delete(asset));
  }
  return builtFiles.get(asset)!;
}

// The real server configures the Studio project context at startup; this
// fixture's conversation actions read it the same way.
configureStudioProjectContext({ env: process.env });

type Handler = (response: ServerResponse, request: IncomingMessage) => void | Promise<void>;
// An AI task call as the AI tasks service makes it; a scenario replaces the default answer with its own.
type AiTaskCall = (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
type GoalView = { status: string; goal: Record<string, unknown> | null;
  target: { segmentId: string | null; capabilities: Record<string, unknown> } };

export function json(response: ServerResponse, value: unknown, status = 200) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

type StatusServerOptions = {
  temporaryEngineId?: "codex" | "opencode" | null; colleague?: boolean; session?: Record<string, any> | null
};

// Production client and real HTTP/Socket.IO transports. Provider responses are
// controlled here so failures never touch a real assistant or user project.
// A supplied session (another spec's mocked session) keeps its own turn and history.
// A start that fails at any step after it has made something (its temporary conversations first) releases all of it,
// as close() would: the start hands over its release as soon as there is something to release.
export async function assistantStatusServer(options: StatusServerOptions = {}) {
  const made: { release?: () => Promise<void> } = {};
  try {
    return await startAssistantStatusServer(options, made);
  } catch (error) {
    await made.release?.();
    throw error;
  }
}

async function startAssistantStatusServer({ temporaryEngineId = null, colleague = false, session: suppliedSession = null }: StatusServerOptions,
  made: { release?: () => Promise<void> }) {
  const session = structuredClone(suppliedSession || directChatSessionPayload);
  const conversation = {
    turnId: "turn-status",
    user: { role: "user", text: "Keep working while the connection recovers.", at: new Date().toISOString() },
    commentary: [{ role: "commentary", text: "I am working on the project.", at: new Date().toISOString() }]
  };
  if (!suppliedSession) {
    session.sessionName = "Status recovery";
    session.agentSession.turn = { active: true, id: "turn-status", state: "active" } as typeof session.agentSession.turn;
  }
  const state = {
    assistantAccess: { ok: true, available: true, canUse: true, ownerOnly: false },
    conversationLog: (suppliedSession ? [] : [conversation]) as Array<Record<string, unknown>>,
    checks: [] as Handler[],
    checkCount: 0,
    checkTimes: [] as number[],
    connectionAttempts: 0,
    subscriptions: [] as string[],
    conversationReads: [] as string[],
    // Awaited by each main conversation read, for example to hold history back.
    beforeConversationRead: null as (() => Promise<void>) | null,
    rejectConnections: false,
    detailCount: 0,
    detailHandler: null as Handler | null,
    messages: [] as Record<string, unknown>[],
    // Replaces the delivery result; a thrown error fails the send.
    deliver: null as ((message: Record<string, unknown>) => unknown) | null,
    steering: true,
    workAfterMessage: false,
    goal: null as GoalView | null,
    goalCommands: [] as Record<string, unknown>[],
    updateGoal: null as ((input: Record<string, unknown>) => unknown | Promise<unknown>) | null,
    interrupts: 0,
    // Each background item stop's itemId (public #64), and the scenario's answer to it (default: stopped).
    backgroundItemStops: [] as string[],
    stopBackgroundItem: null as Handler | null,
    // Main Cancel's message ids; the scenario applies what the cancel changes.
    cancelledMessages: [] as string[],
    cancelMessage: null as ((messageId: string) => void | Promise<void>) | null,
    requests: [] as string[],
    unexpectedRequests: [] as string[],
    session
  };
  const applicationEvents = new EventEmitter();
  const sockets = new Set<Socket>();
  const app = Fastify({ routerOptions: { maxParamLength: 1024 } });
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  const http = createCapabilityHttpRuntime({ fastify: app, actions });
  const owner = { uid: 42, username: "owner", email: "owner@example.com", role: "owner" };
  const id = mainConversationId({ projectSlug: WORKSPACE_SLUG, sessionId: session.sessionId });
  // Like the session store, a turn read carries its saved integration setup decision.
  const turns = () => state.conversationLog.map((turn, index) => {
    const normalized = normalizeConversationTurn(turn, index);
    return normalized && turn.integrationSetup ? { ...normalized, integrationSetup: turn.integrationSetup } : normalized;
  }).filter(Boolean);
  const transcript = createConversationTranscript({ storage: {
    read(_scope, callback) {
      const rows = turns();
      return callback({ listTurnIds: () => rows.map(turn => turn.turnId), readTurn: turnId => rows.find(turn => turn.turnId === turnId) });
    },
    write() { throw new Error("Status fixture receipts are supplied explicitly by the scenario."); }
  } });
  function requireSession(sessionId: string) {
    if (sessionId !== session.sessionId) throw Object.assign(new Error("Unknown status-test session."), { statusCode: 404 });
  }
  let aiTaskService = null;
  // Made just before the server starts (below); release() removes it.
  let colleagueRoot: string | null = null;
  const temporary = temporaryEngineId ? await temporaryConversationsFixture({
    engineId: temporaryEngineId, session, actions,
    publishSessionChanged: (sessionId, event) => publishSessionChanged(sessionId, event),
    // Every turn event production's AI tasks follow (Vibe64AiTasksFeature): `admitted` moves a task to working when
    // its AI takes the turn, before the send has recorded it.
    conversationTurns: {
      starting: (sessionId, turn) => aiTaskService.onTurnStarting({ sessionId, ...turn }),
      admitted: (sessionId, turn) => aiTaskService.onTurnAdmitted({ sessionId, ...turn }),
      settled: (sessionId, conversationId, failure = null) => aiTaskService.onTurnSettled({ sessionId, conversationId, failure })
    },
    onSubscribe: conversationId => state.subscriptions.push(temporaryConversationId({
      projectSlug: WORKSPACE_SLUG, sessionId: session.sessionId, conversationId
    }))
  }) : null;
  // From here every step can fail after something was made: a failed start releases it (assistantStatusServer).
  made.release = release;
  // The real AI task service over the real conversations; only Update's answer is the scenario's.
  const aiTaskWorld = {
    updates: [] as Record<string, unknown>[],
    saves: [] as Record<string, unknown>[],
    setups: [] as Record<string, unknown>[],
    signIns: [] as Record<string, unknown>[],
    overviewReads: 0,
    // The session's workspace preparation, as a session read carries it.
    workspaceSetup: { status: "succeeded" } as Record<string, unknown>,
    // The main chat's turn, as the chat's working indicator reads it: idle unless a scenario says otherwise.
    mainTurn: { active: false } as Record<string, unknown>,
    update: (async () => ({ ok: true })) as AiTaskCall,
    save: (async () => ({ ok: true })) as AiTaskCall,
    // A stopped archive of another session, as the sessions service reads it for Fix it with AI (null: none), and
    // what its check finds still in the way ("" once nothing is).
    archiveProblem: null as Record<string, any> | null,
    archiveObstacle: "",
    inspect: async (): Promise<Record<string, unknown>> => ({ ok: true, unsaved: true, destination: { mode: "local" } }),
    setup: (async () => ({ ok: true, workspaceSetup: { status: "succeeded" } })) as AiTaskCall,
    signIn: (async () => ({ ok: true })) as AiTaskCall,
    onboarding: async (): Promise<Record<string, unknown>> => ({ ok: true, inspection: { state: "ready", diagnostics: [] } }),
    // The Data overview as the database service reads it back.
    overview: async (): Promise<Record<string, unknown>> => ({ ok: true, overview: { present: true, hash: "h1", error: "" },
      coverage: { unreviewed: [], missing: [], missingRelationships: [] }, schema: { tables: [] } }),
    boot() {
      const runtime = async () => {
        const real = await temporary!.project.createRuntimeWithoutSource();
        return { ...real, getSessionWithoutSource: async (id: string) => ({
          ...await real.getSessionWithoutSource(id), workspaceSetup: aiTaskWorld.workspaceSetup }) };
      };
      aiTaskService = createAiTasksService({ logger: silentLogger, hostKinds: [],
        databaseTools: { readOverview: () => {
          aiTaskWorld.overviewReads += 1;
          return aiTaskWorld.overview();
        } },
        // The page's requests name the project; a scenario's turn ends and restarts come from outside any request, where
        // this server, like one that holds one project, names its own.
        project: { createRuntime: runtime, createRuntimeWithoutSource: runtime, readOnboarding: () => aiTaskWorld.onboarding(),
          currentProjectSlug: () => String(currentProjectRequestContext()?.slug || WORKSPACE_SLUG) },
        // A scenario moves a task from outside any request, so nothing names the project for it.
        publishSessionChanged: (sessionId, event) => publishSessionChanged(sessionId, { projectSlug: WORKSPACE_SLUG, ...event }),
        terminals: { ...temporary!.terminals, verifyPreviewIdentity: (_sessionId, input) => {
          aiTaskWorld.signIns.push(input);
          return aiTaskWorld.signIn(input);
        }, agentSessionState: async () => ({ turn: aiTaskWorld.mainTurn }), sessionAssistantWorking: () => false },
        sessions: {
          updateSessionWork: (_sessionId, input) => {
            aiTaskWorld.updates.push(input);
            return aiTaskWorld.update(input);
          },
          saveSessionWork: (_sessionId, input) => {
            aiTaskWorld.saves.push(input);
            return aiTaskWorld.save(input);
          },
          inspectSessionWork: () => aiTaskWorld.inspect(),
          sessionArchiveProblem: async () => aiTaskWorld.archiveProblem,
          sessionArchiveObstacle: async () => aiTaskWorld.archiveObstacle,
          retryWorkspaceSetup: (_sessionId, input) => {
            aiTaskWorld.setups.push(input);
            return aiTaskWorld.setup(input);
          }
        } });
    },
    // What a person's own Fix it with AI sends, for a kind whose notice this fixture doesn't draw.
    start: (kind: string, input: Record<string, unknown>) => aiTaskService.start(session.sessionId, { kind, input, vibe64User: owner }),
    // A new server over the same records and the same AI, as a restart leaves them. whileDown is what happens to
    // the AI while Vibe64 is down: it runs once the old server has stopped, so that server cannot read it first.
    async restart(whileDown: () => Promise<unknown> = async () => {}) {
      aiTaskService.closeRunner();
      await whileDown();
      aiTaskWorld.boot();
      await aiTaskService.resumeInterruptedTasks();
    },
    settled: () => aiTaskService.resumeInterruptedTasks(),
    // Main announces its finished turn with no conversation id, as the terminals do.
    mainTurnEnded: () => aiTaskService.onTurnSettled({ sessionId: session.sessionId, conversationId: "", failure: null }),
    archive: () => aiTaskService.onSessionArchiving(session.sessionId)
  };
  if (temporary) aiTaskWorld.boot();
  const terminals = {
    // This fixture's Main conversation keeps no storage; with temporary conversations, their runtime says what its lacks.
    mainConversationMissingTurnLeaseMethods: [],
    ...temporary?.terminals,
    async openBrowserConversation(sessionId: string) {
      requireSession(sessionId);
      return {
        async read(query = {}) {
          state.conversationReads.push(id);
          await state.beforeConversationRead?.();
          const agent = session.agentSession;
          return { id, engine: agent.providerId,
            segmentId: agent.thread?.id ? `${agent.providerId}:${agent.thread.id}` : null,
            status: agent.turn.active ? "working" : "ready", phase: agent.turn.active ? "working" : "",
            capabilities: { streaming: true, history: true, steering: state.steering, cancellation: true, attachments: true, goals: false },
            goal: state.goal?.goal || null, pendingRequest: null, error: "", streaming: { revision: 0, messages: [] },
            ...await transcript.readConversationLogPage(sessionId, query) };
        },
        subscribe(listener) {
          state.subscriptions.push(id);
          applicationEvents.on("conversation", listener);
          return () => applicationEvents.off("conversation", listener);
        },
        async inspectDelivery({ messageId }) { return { status: "unknown", messageId }; }
      };
    },
    // Routing's Main Cancel always succeeds and answers at once.
    async cancelAgentMessage(sessionId: string, { messageId }) {
      requireSession(sessionId);
      state.cancelledMessages.push(messageId);
      await state.cancelMessage?.(messageId);
      return { ok: true, cancelled: true, messageId, interrupted: false };
    },
    async readCanonicalAgentGoal(sessionId: string) {
      requireSession(sessionId);
      return state.goal || { status: "unsupported", goal: null, target: { segmentId: null, capabilities: { goals: false } } };
    },
    async updateCanonicalAgentGoal(sessionId: string, input) {
      requireSession(sessionId);
      if (!state.updateGoal) throw new Error("This scenario has not supplied a goal command response.");
      const { sessionId: _sessionId, vibe64User: _user, ...command } = input;
      state.goalCommands.push(command);
      return state.updateGoal(command);
    }
  };
  const sessions = {
    async sendAgentMessage(sessionId: string, input) {
      requireSession(sessionId);
      const { vibe64User: _user, ...message } = input;
      state.messages.push(message);
      if (state.deliver) return state.deliver(message);
      if (state.workAfterMessage) { session.agentSession.turn.active = true; publishTurn(); }
      return { ok: true, delivered: true, messageId: message.messageId };
    },
    async interruptAgentTurn(sessionId: string) {
      requireSession(sessionId);
      state.interrupts += 1;
      session.agentSession.turn.active = false;
      publishTurn();
      return { ok: true, interrupted: true };
    },
    async updateAssistantSelection() { throw new Error("This scenario has not supplied a selection response."); },
    browserConversations: createMainBrowserConversations({ actions, inspectHeldMessage: noHeldMessage, terminals })
  };
  const projectContext = { currentPracticeProjectScope: () => null, projectsRoot: "/workspace", async readWorkspaceProject() { return { project: { projectRoot: session.targetRoot } }; } };
  registerVibe64ActionContext(actions, {
    projectContext,
    resolveUser: async () => owner,
    async authorizeProject({ slug }) {
      if (slug !== WORKSPACE_SLUG) throw Object.assign(new Error("Unknown status-test project."), { statusCode: 403 });
    }
  });
  actions.register({ contributorId: "test.status.sessions", domain: "vibe64-sessions",
    actions: createSessionActions({ sessions: withMainChatOperations(sessions) }).filter(action => [
      "vibe64.sessions.conversation.context.read", "vibe64.sessions.agent-message.send",
      "vibe64.sessions.agent-turn.interrupt", "vibe64.sessions.assistant-selection.update"
    ].includes(action.id)).map(action => ({ surfaces: ["app"], channels: ["api", "internal"], ...action })) });
  actions.register({ contributorId: "test.status.terminals", domain: "vibe64-terminals",
    actions: createTerminalActions({ terminals }).filter(action => [
      "vibe64.terminals.agent-goal.canonical.read", "vibe64.terminals.agent-goal.canonical.update"
    ].includes(action.id) || temporary && action.id.startsWith("vibe64.terminals.temporary-conversation."))
      .map(action => ({ surfaces: ["app"], channels: ["api", "internal"], ...action })) });
  if (temporary) {
    const current = new Proxy({}, { get: (_target, name) => aiTaskService[name] });
    actions.register({ contributorId: "test.status.ai-tasks", domain: "vibe64-ai-tasks",
      actions: createAiTaskActions({ aiTasks: current }).map(action => ({ surfaces: ["app"], channels: ["api", "internal"], ...action })) });
    registerAiTaskRoutes(http, { localhostCheckBypassed: false, projectContext });
  }
  if (temporary) registerTerminalRoutes({ ...http, router: {
    register(method, route, ...options) {
      if (route.includes("/temporary-conversations")) return http.router.register(method, route, ...options);
    }
  } }, { terminals, projectContext, routeRelativePath: "vibe64", routeSurface: "app",
    fastify: { get() {} }, // This fixture does not expose the unrelated native terminal WebSocket routes.
    uploads: { readSingleMultipartFile() { throw new Error("This fixture has not supplied a file upload."); } }
  });
  let events;
  let publishSessionChanged;
  const colleagueState = colleague ? {
    sent: [] as Record<string, unknown>[], interrupts: 0,
    beforeSend: null as (() => void | Promise<void>) | null
  } : null;
  // The existing Colleague service fixture controls only model access and the
  // model response. Its common runtime, transcript, actions and facade are real.
  const colleagueProvider = colleague ? defineFeature({
    id: "test.status.colleague", domain: "vibe64-colleague",
    requires: { events: "runtime.events" }, provides: { colleague: "vibe64.colleague" },
    actionDefaults: { channels: ["api", "automation", "internal"], surfaces: ["app"] },
    setup({ events }) {
      const selection = { engineId: "codex", modelProviderId: "openai", modelId: "test-model" };
      // Uncomposed hosts get the default name, as Vibe64ColleagueFeature gives them.
      const service = createColleagueService({ actions, events, systemRoot: colleagueRoot, logger: silentLogger,
        resolveName: nameColleague,
        accounts: { async initializeModelRouting() {} },
        terminals: {
          async requireAssistantSelectionAccess(_selection, { vibe64User }) {
            if (vibe64User?.uid !== owner.uid) throw Object.assign(new Error("Model access denied."), { statusCode: 403 });
          },
          async resolveAssistantSelection(value, options) {
            await this.requireAssistantSelectionAccess(value, options);
            return { ...value, catalogRevision: "current" };
          },
          async resolveAssistantPurpose(_input, options) {
            await this.requireAssistantSelectionAccess(selection, options);
            return { available: true, effectiveSelection: selection };
          },
          createConversationHost(scope) { return { workdir: scope.workdir, stateDirectory: scope.runtimeRoot }; },
          async resolveConversationConfiguration(value, systemPrompt, options) {
            await this.requireAssistantSelectionAccess(value, options);
            return { engine: "api", configuration: { systemPrompt, integrationId: value.modelProviderId, model: value.modelId } };
          },
          async resolveConversationConnection({ assistantSelection: value }, options) {
            await this.requireAssistantSelectionAccess(value, options);
            return { providerId: value.modelProviderId, model: value.modelId,
              sdkPackage: "@ai-sdk/openai-compatible", apiKey: "test", baseURL: "http://colleague.invalid/v1" };
          }
        }
      });
      const routes = createActionRouteScope(vibe64RouteHttp(http, { tags: ["vibe64-colleague"] }), {
        relativePath: "vibe64/colleague", surface: "app", wrapHandler: vibe64RouteHandler({ projectScoped: false })
      });
      routes.actionRoute("GET", "", { actionId: "vibe64.colleague.state.read", buildInput: requestQuery, summary: "Read your Colleague conversation." });
      routes.actionRoute("POST", "/focus", { actionId: "vibe64.colleague.focus.update", buildInput: requestBody, summary: "Colleague focus.update." });
      routes.actionRoute("POST", "/conversations/fresh", { actionId: "vibe64.colleague.conversation.start-fresh", buildInput: requestBody, summary: "Retain the old conversation and start fresh." });
      routes.actionRoute("GET", "/conversations/history", { actionId: "vibe64.colleague.conversation.history.read", buildInput: requestQuery, summary: "List retained conversations." });
      routes.actionRoute("GET", "/conversations/history/page", { actionId: "vibe64.colleague.conversation.history-page.read", buildInput: requestQuery, summary: "Read retained conversation history." });
      return { colleague: { ...service,
        close: () => service.close(),
        async send(input, context, options) {
          colleagueState.sent.push(structuredClone(input));
          await colleagueState.beforeSend?.();
          return service.send(input, context, options);
        },
        async stop(input, context) {
          colleagueState.interrupts += 1;
          return service.stop(input, context);
        },
        browserConversations: { ...service.browserConversations,
          async open(input) {
            const conversation = await service.browserConversations.open(input);
            return { ...conversation,
              read(options) { state.conversationReads.push(input.id); return conversation.read(options); },
              subscribe(listener) { state.subscriptions.push(input.id); return conversation.subscribe(listener); }
            };
          }
        }
      } };
    },
    actions: ({ colleague }) => createColleagueActions({ colleague, usage: createColleagueUsageKnowledge(), navigationPanes: NO_HOST_PANES }),
    async shutdown(_deps, { outputs }) {
      try { await outputs.colleague.close(); }
      finally { await rm(colleagueRoot, { recursive: true, force: true }); }
    }
  }) : null;
  const probe = defineProvider({ id: "test.status.realtime", requires: { realtime: "runtime.realtime", events: "runtime.events" },
    setup(capabilities) {
      events = capabilities.events;
      publishSessionChanged = createSessionChangedPublisher({ events });
      capabilities.realtime.onConnection(({ socket }) => {
        sockets.add(socket);
        // The fixture's page may watch anything: it joins the watched rooms
        // so that real session publications reach it.
        socket.on(PROJECT_WATCH, (input, acknowledge) => {
          void socket.join(input?.sessionId
            ? vibe64SessionViewersRoom(input.projectSlug, input.sessionId)
            : vibe64ProjectSessionsRoom(input?.projectSlug));
          if (typeof acknowledge === "function") acknowledge({ ok: true });
        });
        return () => sockets.delete(socket);
      });
      return {};
    }
  });
  const hosting = createCapabilityRuntime({ providers: [EventProvider, RealtimeProvider,
    ...(colleagueProvider ? [colleagueProvider] : []), Vibe64ConversationsFeature, AssistantFeature, probe],
    inputs: { "runtime.actions": actions, "runtime.http": http, "runtime.fastify": app,
      "runtime.config": { surfaceDefinitions: { app: { enabled: true, requiresWorkspace: false } },
        assistantSurfaces: { app: { settingsSurfaceId: "app", configScope: "global" } } },
      // JSKIT's realtime provider reads where the app runs from runtime.env's APP_ENV and refuses to start without it
      // (appEnvironment, since realtime 0.2.122): the test process's own APP_ENV never reaches it.
      "runtime.env": { APP_ENV: "test" }, "runtime.logger": { debug() {}, info() {}, warn() {}, error() {} }, "vibe64.sessions": sessions,
      "auth.service": { realtime: { requireAuthentication: true }, async authenticateRequest() {
        return { authenticated: !state.rejectConnections, actor: { id: "42" } };
      } }
    }
  });
  function connectionAttempt(request: IncomingMessage) {
    const url = new URL(request.url!, "http://127.0.0.1");
    if (url.pathname === "/socket.io/" && url.searchParams.has("transport") && !url.searchParams.has("sid")) state.connectionAttempts += 1;
  }
  app.addHook("preClose", async () => {
    if (hosting.diagnostics().lifecycleState === "started") await hosting.shutdown();
  });
  app.addHook("onRequest", async request => {
    // The owner is signed in, as resolveUser says. A host's sign-in puts the
    // person on each of their requests, where Colleague's work reads them.
    Object.assign(request, { vibe64User: owner });
    if (request.url.startsWith("/api/assistant/") || colleague && request.url.startsWith("/api/vibe64/colleague")) {
      state.requests.push(`${request.method} ${request.url}`);
    } else if (temporary && request.url.includes("/temporary-conversations")) {
      const route = new URL(request.url, "http://127.0.0.1").pathname.replace(/^\/api(?:\/app\/[^/]+)?/u, "");
      state.requests.push(`${request.method} ${route}`);
    }
  });
  app.setNotFoundHandler(async (parsed, reply) => {
    reply.hijack();
    const request = parsed.raw;
    const response = reply.raw;
    try {
      const url = new URL(request.url!, "http://127.0.0.1");
      const route = url.pathname.replace(/^\/api(?:\/app\/[^/]+)?/u, "");
      if (!url.pathname.startsWith("/api/")) {
        const asset = url.pathname.startsWith("/assets/") ? url.pathname.slice(1) : "index.html";
        const file = await builtFile(asset);
        const mime = asset.endsWith(".js") ? "text/javascript" : asset.endsWith(".css") ? "text/css" : asset.endsWith(".svg") ? "image/svg+xml" : "text/html";
        response.writeHead(200, { "content-type": mime });
        response.end(file);
        return;
      }
      const requestKey = `${request.method} ${route}`;
      const sessionRoute = `/vibe64/sessions/${session.sessionId}`;
      state.requests.push(requestKey);
      if (requestKey === `POST ${sessionRoute}/agent-session`) {
        state.checkCount += 1;
        state.checkTimes.push(Date.now());
        const handler = state.checks.shift();
        if (handler) await handler(response, request);
        else json(response, { ok: true, ...session.agentSession });
        return;
      }
      if (requestKey === `GET ${sessionRoute}`) {
        state.detailCount += 1;
        if (state.detailHandler) await state.detailHandler(response, request);
        else json(response, session);
        return;
      }
      if (requestKey === `POST ${sessionRoute}/agent-message`) {
        json(response, await sessions.sendAgentMessage(session.sessionId, parsed.body));
        return;
      }
      if (requestKey === `POST ${sessionRoute}/agent-turn/interrupt`) {
        json(response, await sessions.interruptAgentTurn(session.sessionId));
        return;
      }
      if (requestKey === `POST ${sessionRoute}/agent-turn/background-items/stop`) {
        state.backgroundItemStops.push(String((parsed.body as Record<string, unknown>)?.itemId || ""));
        if (state.stopBackgroundItem) await state.stopBackgroundItem(response, request);
        else json(response, { ok: true, stopped: true });
        return;
      }
      if (requestKey === "POST /vibe64/project-runtime/open") {
        json(response, { ok: true, runtime: { open: true, reason: "status-test" } });
        return;
      }
      if (requestKey === `POST ${sessionRoute}/updates/check`) {
        json(response, { ok: true, relationship: "current", ahead: 0, behind: 0, updateAvailable: false, incomingVersions: [] });
        return;
      }
      if (requestKey === `POST ${sessionRoute}/presence`) {
        json(response, { ok: true, status: "unavailable" });
        return;
      }
      if (requestKey === "PUT /vibe64/sessions/current") {
        const body = parsed.body as Record<string, unknown>;
        if (body.sessionId !== session.sessionId) {
          state.unexpectedRequests.push(`${requestKey}: ${JSON.stringify(body)}`);
          json(response, { ok: false, error: "Unknown status-test session." }, 404);
        } else {
          json(response, { ok: true, sessionId: session.sessionId });
        }
        return;
      }
      let result: unknown;
      if (route === "/health") result = { ok: true, app: "vibe64" };
      else if (route === "/auth/state") result = { ok: true, authenticated: true, setupRequired: false, user: { ...owner, id: String(owner.uid) } };
      else if (route === "/session") result = { ok: true, csrfToken: "status-e2e", authenticated: true };
      else if (route === "/bootstrap") result = { ...bootstrapPayload,
        session: { ...bootstrapPayload.session, authenticated: true, userId: String(owner.uid) },
        profile: { displayName: owner.username, email: owner.email, avatar: { effectiveUrl: "" } } };
      else if (route === "/vibe64/projects") result = readyProjectSelectionPayload;
      else if (route === "/studio/current-app") result = currentAppPayload;
      else if (route === "/vibe64/env") result = { ok: true, env: { environment: "dev", records: [], unavailable: null } };
      else if (route === "/vibe64/sessions") result = { ok: true, sessions: [session], limits: { openSessionCount: 1 }, creation: { canCreate: true, mode: "direct" } };
      else if (route === "/vibe64/sessions/current") result = { ok: true, sessionId: session.sessionId };
      else if (route === `${sessionRoute}/conversation-log`) result = { ok: true, sessionId: session.sessionId, conversationLog: state.conversationLog, pagination: { count: state.conversationLog.length, totalTurnCount: state.conversationLog.length, hasMoreBefore: false, limit: 20 } };
      else if (route === `${sessionRoute}/assistant-access`) result = state.assistantAccess;
      else if (route === `${sessionRoute}/temporary-conversations`) result = { ok: true, conversations: [] };
      else if (route === `${sessionRoute}/ai-tasks`) result = { ok: true, tasks: [], viewerId: String(owner.uid) };
      else if (route === `${sessionRoute}/work`) result = { ok: true, unsaved: false, operation: null, updateOperation: null };
      else if (route === `${sessionRoute}/work-plan`) result = { ok: true, sessionId: session.sessionId, available: false, current: null, history: [] };
      // The Main chat reads the passes Genesis offers; this project's Genesis offers none.
      else if (route === `${sessionRoute}/passes`) result = { ok: true, sessionId: session.sessionId, unavailable: null, passes: [], recommendation: "" };
      else if (route === `${sessionRoute}/renewal`) result = { ok: true, renewal: null, viewerScope: "status-test-owner" };
      else if (route === `${sessionRoute}/agent-goal`) result = { ok: true, status: "unsupported" };
      else if (route === `${sessionRoute}/main-chat-approvals`) result = { ok: true, sessionId: session.sessionId, owner: true, practice: false,
        viewer: { id: owner.username, username: owner.username, displayName: owner.username }, ownerName: owner.username, entries: [] };
      else if (route === `${sessionRoute}/source-editor/stars`) result = { ok: true, files: [] };
      else if (route === "/vibe64/pages/stars") result = { ok: true, pages: [] };
      else if (route === `/vibe64/usage-recordings/sessions/${session.sessionId}/current`) result = { recording: null, serverTime: new Date().toISOString() };
      else if (route === "/vibe64/settings") result = { ok: true, promptHints: { enabled: false } };
      else if (route === "/vibe64/accounts") result = { ok: true, ready: true, accounts: [] };
      else if (route === "/vibe64/accounts/model-routing") result = { ok: true, revision: 0, canConfigure: true, mainSelection: null };
      else if (route === "/vibe64/accounts/codex-providers") result = { ok: true, providers: [] };
      else if (route === "/vibe64/accounts/ai-connections") result = { ok: true, connections: [] };
      else if (route === "/vibe64/training/learning-mode") result = { ok: true, available: true, learningMode: null };
      else if (route === "/vibe64/training/courses") result = { ok: true, courses: [] };
      else if (route === "/vibe64/training/learning") result = { ok: true, available: false };
      else if (route === "/vibe64/colleague") result = { ok: false, error: "Colleague is not part of this scenario." };
      else result = shellReads.get(route);
      if (request.method !== "GET" || result === undefined) {
        state.unexpectedRequests.push(requestKey);
        json(response, { ok: false, error: `Unexpected status fixture request: ${requestKey}` }, 404);
        return;
      }
      json(response, result);
    } catch (error) {
      if (!response.headersSent) json(response, { ok: false, error: String(error) }, 500);
      else response.destroy();
    }
  });
  function broadcast(event: string, payload: Record<string, unknown>) {
    void events.publish({ type: event, realtime: { audience: "all_clients", event, payload } });
  }
  // The server sends a change in full to the session's viewers and, unless it
  // is streamed work, its summary to the project's pages; this fixture's page
  // is both.
  function broadcastSessionChange(payload: Record<string, unknown>, { summary = true } = {}) {
    broadcast("vibe64.session.changed", payload);
    if (summary) broadcast("vibe64.session.summary.changed", payload);
  }
  function publishTurn() {
    session.revision += 1;
    session.manifest.revision = session.revision;
    broadcastSessionChange({
      projectSlug: WORKSPACE_SLUG,
      sessionId: session.sessionId,
      revision: session.revision,
      reason: session.agentSession.turn.active ? "codex-app-server-turn-active" : "codex-app-server-turn-idle",
      agentSession: session.agentSession
    });
    applicationEvents.emit("conversation", { type: "phase", phase: session.agentSession.turn.active ? "working" : "" });
  }
  // Everything the server made: its runtime (Colleague's folder with it), its AI task runner and its temporary
  // conversations' folder. close() releases it, and so does a start that fails after making any of it.
  async function release() {
    try { await app.close(); }
    finally {
      aiTaskService?.closeRunner();
      await temporary?.close();
      if (colleagueRoot) await rm(colleagueRoot, { recursive: true, force: true });
      applicationEvents.removeAllListeners();
    }
  }
  if (colleague) colleagueRoot = await mkdtemp(path.join(tmpdir(), "vibe64-browser-colleague-"));
  await hosting.start();
  http.start();
  // Observe initial Engine.IO handshakes after Socket.IO installs its request
  // handler. Polling upgrades carry sid and are not another connection attempt.
  app.server.on("request", connectionAttempt);
  await app.listen({ port: 0, host: "127.0.0.1" });
  // Upgrades are only observed, once the server listens: since realtime 0.2.122 a server whose own 'upgrade'
  // listeners are there as it starts listening, without config.realtime.upgradePaths, fails to start (23 Dec 2026:
  // every spec on this server failed so), and realtime itself refuses at once, with a 404, an upgrade nothing takes,
  // such as the browser-lifecycle or terminal sockets this fixture does not serve.
  app.server.on("upgrade", connectionAttempt);
  return {
    state,
    temporary,
    colleague: colleagueState,
    conversationId: id,
    connectionCount: () => sockets.size,
    url: `http://127.0.0.1:${(app.server.address() as { port: number }).port}`,
    publishTurn,
    connectionsChanged() {
      broadcast("vibe64.connections.changed", { accountId: "codex" });
    },
    presence(payload: Record<string, unknown>) {
      broadcast("vibe64.session.presence.changed", payload);
    },
    // Streamed work passes { summary: false }: the server sends it only to the
    // session's viewers, never to the project's session list.
    sessionChanged(reason: string, payload: Record<string, unknown> = {}, { summary = true } = {}) {
      session.revision += 1;
      broadcastSessionChange({
        projectSlug: WORKSPACE_SLUG, sessionId: session.sessionId,
        revision: session.revision, reason, ...payload
      }, { summary });
      const patch = payload.conversationLogPatch as { type: string; turn: Record<string, unknown> } | undefined;
      applicationEvents.emit("conversation", patch
        ? { type: "transcript", patch: { ...patch, turn: normalizeConversationTurn(patch.turn) } }
        : { type: "phase" });
    },
    progress(text: string) {
      conversation.commentary.push({ role: "commentary", text, at: new Date().toISOString() });
      broadcastSessionChange({
        projectSlug: WORKSPACE_SLUG, sessionId: session.sessionId,
        reason: "codex-app-server-commentary",
        conversationLogPatch: { type: "upsert-turn", turn: conversation }
      }, { summary: false });
      applicationEvents.emit("conversation", { type: "transcript", patch: { type: "upsert-turn", turn: normalizeConversationTurn(conversation) } });
    },
    aiTasks: aiTaskWorld,
    disconnect() {
      for (const socket of sockets) socket.conn.close();
    },
    forceDisconnect() {
      for (const socket of sockets) socket.disconnect(true);
    },
    async close() {
      app.server.closeAllConnections();
      await release();
    }
  };
}

// The page's HTTP stays mocked; its chat uses this server's real conversation
// owner and Socket.IO transport, and so do its temporary conversations when the
// server serves Temporary AI, and Colleague's own reads when it serves Colleague:
// Colleague names its conversation there, which the page then reads and
// subscribes to here. Studio sockets must come from the server's own origin, so
// they are relayed from Node, letting a page's clock run ahead of real time when
// a test moves it (allowClockAhead, below).
export async function relayConversation(page: Page, server: { url: string; temporary?: unknown; colleague?: unknown }) {
  const relay = (url: string | RegExp) => page.route(url, async (route) => {
    const { pathname, search } = new URL(route.request().url());
    const response = await route.fetch({ url: `${server.url}${pathname}${search}`,
      headers: { ...route.request().headers(), origin: server.url } }).catch(() => null);
    // Requests still in flight when the test ends find the server closed.
    await (response ? route.fulfill({ response }) : route.abort()).catch(() => {});
  });
  await relay("**/api/assistant/**");
  if (server.temporary) await relay(/\/(?:temporary-conversations|ai-tasks)(?:[/?]|$)/u);
  if (server.colleague) await relay(/\/api\/vibe64\/colleague(?:[/?]|$)/u);
  // How far a page's clock may run ahead of real time on the connections it opens from now on (allowClockAhead).
  let clockAhead = 0;
  // The page's open connections (past engine.io's open packet), each with the pongs its page still owes (ping).
  const open = new Set<{ send: (message: string) => void; pongs: Array<() => void> }>();
  await page.routeWebSocket(/\/socket\.io\//u, (route) => {
    const url = new URL(route.url());
    const upstream = new WebSocket(`${server.url.replace("http", "ws")}${url.pathname}${url.search}`, { origin: server.url });
    const pending: string[] = [];
    const connection = { send: (message: string) => route.send(message), pongs: [] as Array<() => void> };
    const closed = () => {
      open.delete(connection);
      for (const answered of connection.pongs.splice(0)) answered();
    };
    upstream.on("open", () => { for (const message of pending.splice(0)) upstream.send(message); });
    upstream.on("message", (data, isBinary) => {
      const text = isBinary ? "" : data.toString();
      if (text.startsWith("0{")) open.add(connection);
      // Engine.io's open packet ("0{...}") tells the page how long it waits for the server's next ping.
      if (clockAhead && text.startsWith("0{")) {
        const handshake = JSON.parse(text.slice(1));
        route.send(`0${JSON.stringify({ ...handshake, pingTimeout: handshake.pingTimeout + clockAhead })}`);
        return;
      }
      route.send(isBinary ? data as Buffer : text);
    });
    upstream.on("close", () => { closed(); route.close().catch(() => {}); });
    // A reconnect after the test closed its server finds nothing listening.
    upstream.on("error", () => { closed(); route.close().catch(() => {}); });
    route.onMessage((message) => {
      // The page's pong ("3") answers a ping, the server's or this relay's: the server takes either as a heartbeat.
      if (message === "3") connection.pongs.shift()?.();
      if (upstream.readyState === WebSocket.OPEN) upstream.send(message);
      else pending.push(String(message));
    });
    route.onClose(() => { closed(); upstream.close(); });
  });
  return {
    /**
     * Lets the page's clock run up to `milliseconds` ahead of real time on the connections it opens from now on. The
     * server pings on real time, every pingInterval (25 s), and the page gives it up as gone once a ping is
     * pingInterval + pingTimeout (45 s) overdue by its own clock: a test that jumps that clock 30 s would see the page
     * drop its connection soon after and show it as lost while it reconnects. The open packet the page receives carries
     * the server's pingTimeout plus this allowance instead.
     * @param {number} milliseconds
     */
    allowClockAhead: (milliseconds: number) => { clockAhead = milliseconds; },
    /**
     * Pings each of the page's open connections as the server does, resolving once each page has answered. The page
     * also keeps its own watch (vibe64RealtimeLiveness.js, 14 Dec 2026): a connection it has heard nothing on for 50 s
     * by its own clock, whatever the open packet allows, it closes and opens again. A test that moves the page's clock
     * 30 s more than once pings before each move, as real time would have brought the server's pings by then.
     */
    ping: () => Promise.all([...open].map((connection) => new Promise<void>((answered) => {
      connection.pongs.push(answered);
      connection.send("2");
    })))
  };
}

// The original durable-conversation unit fixture supplies this same store,
// write lock, attachments, routing selection and controlled native method seam.
// Canonical history, receipts, command coordination and publication stay real.
// Its scratch root is removed by close(), or here when setup itself fails.
async function temporaryConversationsFixture(options) {
  const root = await mkdtemp(path.join(tmpdir(), "vibe64-browser-conversations-"));
  try { return await temporaryConversationsFixtureAt(root, options); }
  catch (error) {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
    throw error;
  }
}

async function temporaryConversationsFixtureAt(root, { engineId, session, actions, publishSessionChanged, onSubscribe, conversationTurns }) {
  const targetRoot = path.join(root, "project");
  await mkdir(targetRoot);
  const selection = { engineId, modelProviderId: engineId === "opencode" ? "deepseek" : "openai",
    agentId: engineId === "opencode" ? "build" : "codex", modelId: "main-model", variantId: "high",
    catalogRevision: `sha256:${"a".repeat(64)}` };
  const capabilities = { engineId, transportId: engineId === "codex" ? "codex_app_server" : "opencode_server",
    revision: `sha256:${"b".repeat(64)}`, defaults: selection, agents: [{ id: selection.agentId, mode: "primary" }],
    modelProviders: [{ id: selection.modelProviderId, connected: true, models: [
      { id: "main-model", status: "available", variants: [{ id: "high" }] }
    ] }] };
  const stateRoot = path.join(root, "runtime");
  const store = createVibe64SessionStore({ projectContextRoot: targetRoot, projectRuntimeRoot: stateRoot });
  await store.createSession({ runtimeKind: "genesis", sessionId: session.sessionId, metadata: {
    ...sourceMetadata(targetRoot, session.sessionId), assistant_selection: serializeVibe64AssistantSelection(selection)
  } });
  const runtime = { store, stateRoot, getSession: id => store.readSession(id), getSessionWithoutSource: id => store.readSession(id),
    listSessionSummaries: async () => [{ sessionId: session.sessionId }] };
  const project = { createRuntime: async () => runtime, createRuntimeWithoutSource: async () => runtime };
  const attachments = createSessionAttachments({ project,
    env: { VIBE64_CODEX_ATTACHMENTS_ROOT: path.join(root, "uploads") } });
  const native = new Map();
  // Turns each native conversation has taken, kept apart from what its reads answer.
  const nativeTurnsStarted = new Map<string, number>();
  let nextNativeId = 0;
  const captured = { temporaryCreates: [] as Record<string, unknown>[], temporaryTurns: [] as Record<string, unknown>[],
    temporaryDeletes: 0, startedTurns: 0, outcome: (() => "continue") as (turn: number) => string,
    // Stops and deletions that reached a native conversation, whatever asked for them.
    nativeStops: 0, nativeDeletes: 0,
    // Awaited before each native start; a throw is that start's failure.
    beforeNativeTurn: (async () => {}) as (turn: number) => Promise<void>,
    // Awaited before a native stop, so a scenario can hold a Stop or Cancel in flight.
    beforeNativeStop: async (): Promise<void> => {},
    // Replaces the completed native result, for example { status: "inProgress" }.
    nativeTurn: (() => null) as (turn: number) => Record<string, unknown> | null,
    // Awaited after an AI task's send has started the AI's turn, before the send returns: a slow host still
    // recording the send (its receipt, binding, transcript and delivery) holds it there for seconds.
    afterTurnStart: async (): Promise<void> => {} };
  const sessionAgent = {
    async inspectAssistantPurposes() { return {}; },
    async assistantAccess() { return { canUse: true }; },
    async requireAssistantAccessForSelection() {},
    async resolveSelection(input) { return resolveVibe64AssistantSelection(capabilities, input); },
    async createConversation() {
      const conversationId = `native-${++nextNativeId}`;
      native.set(conversationId, { status: "ready", runId: "", messages: [], accepted: new Set() });
      return { ok: true, conversationId };
    },
    async readConversation(_id, input) {
      const record = native.get(input.conversationId);
      if (!record) throw new Error("The controlled native conversation is unavailable.");
      const { accepted, ...response } = record;
      return { ok: true, ...response, admitted: accepted.has(input.messageId) };
    },
    async startConversationTurn(_id, input) {
      await captured.beforeNativeTurn(captured.temporaryTurns.length);
      await input.onPromptSending?.({ threadId: input.conversationId });
      const record = native.get(input.conversationId);
      const runId = `temporary-run-${captured.temporaryTurns.length}`;
      const message = "Temporary recovery complete.";
      const text = input.outputSchema ? JSON.stringify({ kind: captured.outcome(captured.temporaryTurns.length),
        message, report: message }) : message;
      record.accepted.add(input.messageId);
      const replacement = captured.nativeTurn(captured.temporaryTurns.length);
      if (replacement) Object.assign(record, { runId, text: "", error: "" }, replacement);
      else {
        Object.assign(record, { status: "completed", runId, text });
        record.messages.push({ id: `${runId}-assistant`, role: "assistant", text, at: new Date().toISOString(), complete: true });
      }
      captured.startedTurns += 1;
      nativeTurnsStarted.set(input.conversationId, (nativeTurnsStarted.get(input.conversationId) ?? 0) + 1);
      return { ok: true, runId, status: "inProgress" };
    },
    async stopConversation(_id, input) {
      captured.nativeStops += 1;
      await captured.beforeNativeStop();
      native.get(input.conversationId).status = "interrupted";
      return { ok: true };
    },
    async deleteConversation(_id, input) {
      captured.nativeDeletes += 1;
      native.delete(input.conversationId);
      return { ok: true };
    }
  };
  const routingStore = createAssistantRoutingStore({ systemRoot: root });
  const role = { ...resolveVibe64AssistantSelection(capabilities, { ...selection, catalogRevision: capabilities.revision }), selectionSource: "explicit" };
  // The owner's setup with its recommended "Same as" roles.
  await routingStore.write({ owner: { senior: role, junior: role, router: role, quickHelper: role, colleague: { follows: "senior" },
    fix: { follows: "junior" }, explain: { follows: "quickHelper" } }, nonOwner: {} }, 0);
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, providers: [{ id: engineId, transportId: capabilities.transportId, capabilities: async () => capabilities }],
    readRoutingConfiguration: () => routingStore.read(),
    readAssistantAccess: async () => ({ available: true, ownerOnly: false, connectionIdentity: "browser-fixture-connection" }) });
  Object.assign(sessionAgent, { resolveAssistantPurpose: (input, options) => manager.resolveAssistantPurpose(input, options) });
  let service;
  const common = createConversationRuntime({
    authorize: async ({ context, conversationId }) => conversationId === session.sessionId && context.sessionId === conversationId,
    host: { conversation: ({ id, context }) => service.conversationBinding(id, context) }
  });
  service = createSessionConversations({ systemRoot: root, sessionAgent, conversationRuntime: common, actions, attachments,
    logger: silentLogger,
    prepareAgentSkills: async () => {},
    // The controlled native methods need no engine preparation.
    prepareSelection: async () => {},
    readSessionContext: async (sessionId, options = {}) => ({
      ...options, runtime, session: await runtime.getSession(sessionId)
    }),
    routingWaitMs: 10_000,
    runAgentWrite: async (sessionId, options, operation, lockOptions) => {
      const result = await runVibe64AgentWriteExclusive(runtime, sessionId, async () => {
        const currentSession = await runtime.getSession(sessionId);
        return operation({ ...options, runtime, session: currentSession });
      }, lockOptions);
      return result.value;
    },
    publishSessionChanged,
    publishConversation: event => common.publishNative(event),
    conversationTurns
  });
  const commandInput = input => {
    const { sessionId, conversationId, vibe64User, originId, ...body } = input;
    return body;
  };
  /** Moves the conversation's turn as its AI would, then tells Vibe64 it ended. */
  async function endNativeTurn(conversationId: string, ending: { status?: string; text: string; message?: string; error?: string }) {
    const record = await store.readSessionConversation(session.sessionId, conversationId);
    const nativeRecord = native.get(record.providerConversationId);
    Object.assign(nativeRecord, { status: ending.status || "completed", text: ending.text, error: ending.error || "" });
    if (ending.message) nativeRecord.messages.push({ id: `${nativeRecord.runId}-assistant`, role: "assistant", text: ending.message,
      at: new Date().toISOString(), complete: true });
    await service.afterTemporaryTurn(session.sessionId, { conversationId: record.providerConversationId,
      temporaryRun: { active: false, state: nativeRecord.status, providerTurnId: nativeRecord.runId } });
  }
  return {
    captured,
    endNativeTurn,
    project,
    store,
    /** How many turns the AI has taken in this conversation (an AI task's id), 0 before it has one. */
    async startedTurnsOf(conversationId: string) {
      const record = await store.readSessionConversation(session.sessionId, conversationId);
      return record ? nativeTurnsStarted.get(record.providerConversationId) ?? 0 : 0;
    },
    /** What the AI says about its work while its turn runs. */
    async say(conversationId: string, text: string) {
      const record = await store.readSessionConversation(session.sessionId, conversationId);
      const nativeRecord = native.get(record.providerConversationId);
      nativeRecord.messages.push({ id: `say-${nativeRecord.messages.length}`, role: "commentary", text, at: new Date().toISOString(), complete: true });
    },
    async setNativeStatus(conversationId: string, status: string) {
      const record = await store.readSessionConversation(session.sessionId, conversationId);
      native.get(record.providerConversationId).status = status;
    },
    async seed(records) {
      for (const record of records) await service.createTemporaryConversation(session.sessionId, {
        conversationId: record.conversationId, presentation: { title: record.title, draft: record.draft }, agentSettings: record.agentSettings
      });
    },
    terminals: {
      ...service,
      mainConversationMissingTurnLeaseMethods: common.missingTurnLeaseMethods,
      async createTemporaryConversation(sessionId, input, ...options) {
        captured.temporaryCreates.push({ ...commandInput(input), conversationId: input.conversationId });
        return service.createTemporaryConversation(sessionId, input, ...options);
      },
      async startTemporaryConversationTurn(sessionId, input, ...options) {
        captured.temporaryTurns.push(commandInput(input));
        const started = await service.startTemporaryConversationTurn(sessionId, input, ...options);
        await captured.afterTurnStart();
        return started;
      },
      async deleteTemporaryConversation(sessionId, input) {
        captured.temporaryDeletes += 1;
        return service.deleteTemporaryConversation(sessionId, input);
      },
      async openTemporaryBrowserConversation(sessionId, conversationId, options) {
        const handle = await common.open({ id: sessionId, context: { ...options, sessionId,
          temporaryConversationId: conversationId, runtime, session: await runtime.getSession(sessionId) } });
        return { ...handle, subscribe(listener) { onSubscribe(conversationId); return handle.subscribe(listener); } };
      }
    },
    async close() { await service.close(); await common.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }); }
  };
}
