import assert from "node:assert/strict";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ACTION_READ_CONVERSATION_CONTEXT,
  ACTION_PIN_SESSION,
  ACTION_RENAME_SESSION,
  ACTION_SKIP_INTEGRATION_SETUP,
  ACTION_RESUME_INTEGRATION_SETUP,
  ACTION_CANCEL_SESSION_RENEWAL,
  ACTION_CONFIRM_SESSION_RENEWAL,
  ACTION_INSPECT_REPOSITORY_HISTORY,
  ACTION_INSPECT_REPOSITORY_VERSION_FILE_DIFF,
  ACTION_INSPECT_REPOSITORY_VERSION_FILES,
  ACTION_ARCHIVE_SESSION,
  ACTION_START_SESSION_ARCHIVE,
  ACTION_CREATE_PULL_REQUEST,
  ACTION_START_SESSION_PULL_REQUEST,
  ACTION_CREATE_SESSION,
  ACTION_START_SESSION_CREATION,
  ACTION_INSPECT_ASSISTANT_ACCESS,
  ACTION_INSPECT_SESSION,
  ACTION_INSPECT_SESSION_RENEWAL,
  ACTION_INSPECT_SESSION_CHANGE_DIFF,
  ACTION_INSPECT_SESSION_CHANGES,
  ACTION_INSPECT_SESSION_WORK,
  ACTION_LIST_ASSISTANT_CAPABILITIES,
  ACTION_LIST_ARCHIVED_SESSIONS,
  ACTION_LIST_SESSIONS,
  ACTION_READ_SESSION_CONVERSATION_LOG,
  ACTION_REQUEST_SESSION_RENEWAL_DRAFT,
  ACTION_RETRY_SESSION_RENEWAL,
  ACTION_RETRY_WORKSPACE_SETUP,
  ACTION_SAVE_SESSION_WORK,
  ACTION_START_SESSION_SAVE,
  ACTION_START_SESSION_UPDATE,
  ACTION_CHECK_SESSION_UPDATES,
  ACTION_UPDATE_SESSION_WORK,
  ACTION_UPDATE_CURRENT_SESSION,
  ACTION_UPDATE_ASSISTANT_MODEL_ACCESS,
  ACTION_UPDATE_ASSISTANT_SELECTION,
  ACTION_UPDATE_SESSION_RENEWAL_DRAFT,
  ACTION_UPDATE_SESSION_PRESENCE,
  ACTION_SEND_AGENT_MESSAGE,
  ACTION_INTERRUPT_AGENT_TURN,
  ACTION_STOP_AGENT_BACKGROUND_ITEM,
  ACTION_BROADCAST_SESSION_PREVIEW_STATE,
  ACTION_ZAP_SESSION_CONVERSATION,
  createSessionActions
} from "../../packages/vibe64-sessions/src/server/sessionActions.js";
import { sessionConversationZapInputValidator } from "../../packages/vibe64-sessions/src/server/inputSchemas.js";
import {
  VIBE64_CODEX_DEFAULT_MODEL,
  VIBE64_CODEX_DEFAULT_THINKING,
  vibe64AssistantSelectionFromMetadata
} from "../../packages/vibe64-runtime/src/shared/index.js";
import { createSessionsService as createService, withMainChatOperations } from "./vibe64SessionsTestHelpers.js";
import { createMainBrowserConversations } from "../../packages/vibe64-sessions/src/server/mainBrowserConversations.js";
import { createSessionAssistant } from "../../packages/vibe64-sessions/src/server/sessionAssistant.js";
import { createAssistantRouting } from "../../packages/vibe64-terminals/src/server/assistantRouting.js";
import { createSessionAgentManager } from "../../packages/vibe64-terminals/src/server/agent/sessionAgentManager.js";
import { mainConversationId, temporaryConversationId } from "../../packages/vibe64-sessions/src/shared/conversationIdentity.js";
import {
  developmentDatabasePolicy
} from "../../packages/vibe64-project/src/server/developmentDatabasePolicy.js";
import {
  runProjectSessionPolicyExclusive
} from "../../packages/vibe64-project/src/server/projectSourceMutationLock.js";
import {
  vibe64StatusCode
} from "../../packages/vibe64-core/src/server/serverResponses.js";
import {
  createSessionChangedPublisher
} from "../../packages/vibe64-core/src/server/sessionRealtimeEvents.js";
import {
  runVibe64AgentWriteExclusive,
  runVibe64SessionRepositoryExclusive
} from "../../packages/vibe64-runtime/src/server/agentWriteLock.js";
import { runWithProjectRequestContext } from "../../packages/vibe64-core/src/server/projectRequestContext.js";
import { runWithPracticeProjectContext } from "../../packages/vibe64-core/src/server/practiceContext.js";
import {
  createVibe64SessionStore
} from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import {
  Vibe64SessionRuntime
} from "../../packages/vibe64-runtime/src/server/runtime.js";
import {
  projectRuntimeRoot,
  sourceMetadata,
  underActionPolicy,
  withTemporaryRoot
} from "./vibe64TestHelpers.js";
import { sessionAgentManagerDefaults } from "../fixtures/sessionAgentManagerDefaults.js";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { sessionWorkProblem } from "../../packages/vibe64-terminals/src/shared/sessionWorkProblem.js";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createVibe64ActionPolicy, registerVibe64ActionContext } from "@local/vibe64-core/server/actionContext";
import { configureEditor } from "./editorOwnerContext.js";

// Only named, never created: configuring the editor touches no disk. The standalone editor, whose caller with no
// signed-in person is its one person (actsAsWorkspaceOwner).
configureEditor(path.join(os.tmpdir(), "vibe64SessionsDirect-editor"), { standalone: true });

// No Main chat send is held by these conversations' sessions.
const noHeldMessage = () => null;

function agentWriteLockHarness() {
  const active = new Set();
  const attempts = [];
  return {
    attempts,
    store: {
      async assertSessionNotPinned() {},
      async listSessionsForRenewal() { return []; },
      async listSessionConversations() { return []; },
      async writeMetadataValue() {},
      async runSessionExclusive(sessionId, operationName, operation) {
        attempts.push({ operationName, sessionId });
        // The session's repository lock and the goal settings lock are their own; every other is the agent-write lock.
        const key = ["assistant-settings", "session-repository-write"].includes(operationName) ? operationName : "agent-operation";
        if (active.has(key)) {
          return {
            acquired: false,
            value: null
          };
        }
        active.add(key);
        try {
          return {
            acquired: true,
            value: await operation()
          };
        } finally {
          active.delete(key);
        }
      }
    }
  };
}

const initialPlanSelection = {
  agentId: "build", catalogRevision: `sha256:${"a".repeat(64)}`, engineId: "opencode", modelId: "big-pickle",
  modelProviderId: "opencode", schema: "vibe64.assistant-selection.v1", variantId: ""
};

// A new chat's passes after a plan and automatic save; a Custom model keeps the chat's own.
const defaultSteps = { autoSave: true, workInParallel: true, fullTestSuite: true };
const customSteps = defaultSteps;

// A new chat starts in Auto on the defaults.
function assertInitialPlanMetadata(metadata = {}, createdBy = "", mode = "auto") {
  assert.equal(metadata.created_by, createdBy);
  assert.deepEqual(vibe64AssistantSelectionFromMetadata(metadata), initialPlanSelection);
  assert.deepEqual(JSON.parse(metadata.assistant_routing), { mode, ...defaultSteps });
}

async function requireAgentWrite(runtime, sessionId, operation) {
  const exclusive = await runVibe64AgentWriteExclusive(runtime, sessionId, operation);
  if (!exclusive.acquired) {
    const error = new Error(exclusive.value.error);
    error.code = exclusive.value.code;
    error.retryable = exclusive.value.retryable;
    throw error;
  }
  return exclusive.value;
}

function sessionCreationPolicyHarness({
  allowSharedDatabaseSessions = false,
  answerMs,
  beforeCreate = async () => {},
  initialSessions = [],
  initializeModelRouting = async () => ({ ok: true }),
  managed = true,
  resolveAssistantPurpose = async (input) => ({ available: true,
    effectiveSelection: input.override?.selection || initialPlanSelection, connectionIdentity: "workspace-ai" }),
  requireAssistantSelectionAccess = async () => ({ ok: true }),
  publishSessionChanged = async () => {},
  projectRuntimeRoot: runtimeRoot,
  resolveAssistantSelection = null,
  scope = "session",
  startWorkspaceSetup = () => ({ completion: null })
} = {}) {
  const openSessions = initialSessions.map((session) => ({
    status: "active",
    ...session
  }));
  const creationInputs = [];
  let runtimeCreations = 0;
  let nextSession = openSessions.length + 1;
  const runtime = {
    store: {
      ...(runtimeRoot ? { assertSessionCreationAbsent: createVibe64SessionStore({
        projectRuntimeRoot: runtimeRoot
      }).assertSessionCreationAbsent } : {}),
      async listSessionsForRenewal() {
        return openSessions.map((session) => ({ ...session }));
      }
    },
    async createSession(input) {
      creationInputs.push(input);
      await beforeCreate();
      const session = {
        sessionId: input.sessionId || `session-${nextSession}`,
        status: "active",
        workspaceSetup: {
          status: "unconfigured"
        }
      };
      nextSession += 1;
      openSessions.push(session);
      return session;
    },
    async getSession(sessionId) {
      return openSessions.find((session) => session.sessionId === sessionId) || null;
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async listSessionSummaries() {
      return openSessions
        .filter((session) => ["active", "blocked", "renewal_quiesced"].includes(session.status))
        .map((session) => ({ ...session }));
    }
  };
  const project = {
    async createRuntime() {
      runtimeCreations += 1;
      return runtime;
    },
    createRuntimeWithoutSource(options) { return this.createRuntime(options); },
    async developmentDatabasePolicy({ openSessions: currentSessions = [] } = {}) {
      return developmentDatabasePolicy({
        managed,
        allowSharedDatabaseSessions,
        openSessions: currentSessions,
        scope
      });
    },
    runProjectSessionPolicyExclusive(operation, options = {}) {
      return runProjectSessionPolicyExclusive(runtimeRoot, operation, options);
    }
  };
  const service = createService({
    answerMs,
    initializeModelRouting,
    project,
    publishSessionChanged,
    terminals: {
      requireAssistantSelectionAccess,
      resolveAssistantPurpose,
      ...(typeof resolveAssistantSelection === "function"
        ? { resolveAssistantSelection }
        : {})
    },
    setupRunner: {
      isRunning: () => false,
      start: startWorkspaceSetup,
      wait: () => null
    }
  });
  return {
    creationInputs,
    openSessions,
    project,
    get runtimeCreations() {
      return runtimeCreations;
    },
    runtime,
    service
  };
}

test("sessions expose only direct chat and source actions", () => {
  assert.deepEqual(createSessionActions({ sessions: withMainChatOperations({}) }).map((action) => action.id), [
    ACTION_READ_CONVERSATION_CONTEXT,
    ACTION_PIN_SESSION,
  ACTION_RENAME_SESSION,
    ACTION_RESUME_INTEGRATION_SETUP,
    ACTION_SKIP_INTEGRATION_SETUP,
    ACTION_INSPECT_REPOSITORY_HISTORY,
    ACTION_INSPECT_REPOSITORY_VERSION_FILES,
    ACTION_INSPECT_REPOSITORY_VERSION_FILE_DIFF,
    ACTION_LIST_SESSIONS,
    ACTION_LIST_ARCHIVED_SESSIONS,
    ACTION_LIST_ASSISTANT_CAPABILITIES,
    ACTION_UPDATE_ASSISTANT_MODEL_ACCESS,
    ACTION_CREATE_SESSION,
    ACTION_START_SESSION_CREATION,
    ACTION_UPDATE_CURRENT_SESSION,
    ACTION_INSPECT_SESSION,
    ACTION_UPDATE_ASSISTANT_SELECTION,
    ACTION_INSPECT_SESSION_RENEWAL,
    ACTION_REQUEST_SESSION_RENEWAL_DRAFT,
    ACTION_UPDATE_SESSION_RENEWAL_DRAFT,
    ACTION_CANCEL_SESSION_RENEWAL,
    ACTION_CONFIRM_SESSION_RENEWAL,
    ACTION_RETRY_SESSION_RENEWAL,
    ACTION_ZAP_SESSION_CONVERSATION,
    ACTION_INSPECT_SESSION_CHANGES,
    ACTION_INSPECT_SESSION_CHANGE_DIFF,
    ACTION_INSPECT_SESSION_WORK,
    ACTION_CREATE_PULL_REQUEST,
    ACTION_START_SESSION_PULL_REQUEST,
    ACTION_SAVE_SESSION_WORK,
    ACTION_START_SESSION_SAVE,
    ACTION_CHECK_SESSION_UPDATES,
    ACTION_UPDATE_SESSION_WORK,
    ACTION_START_SESSION_UPDATE,
    ACTION_READ_SESSION_CONVERSATION_LOG,
    ACTION_RETRY_WORKSPACE_SETUP,
    ACTION_ARCHIVE_SESSION,
    ACTION_START_SESSION_ARCHIVE,
    ACTION_SEND_AGENT_MESSAGE,
    "vibe64.sessions.main-chat-approvals.read",
    "vibe64.sessions.main-chat-approvals.edit",
    "vibe64.sessions.main-chat-approvals.withdraw",
    "vibe64.sessions.main-chat-approvals.decline",
    "vibe64.sessions.main-chat-approvals.approve",
    ACTION_INSPECT_ASSISTANT_ACCESS,
    ACTION_INTERRUPT_AGENT_TURN,
    ACTION_STOP_AGENT_BACKGROUND_ITEM,
    ACTION_UPDATE_SESSION_PRESENCE,
    ACTION_BROADCAST_SESSION_PREVIEW_STATE
  ]);
  const contextRead = createSessionActions({ sessions: withMainChatOperations({}) }).find(action => action.id === ACTION_READ_CONVERSATION_CONTEXT);
  assert.deepEqual(contextRead.channels, ["internal"]);
  assert.equal(contextRead.extensions.assistant.exclude, true);
  const createAction = createSessionActions({ sessions: withMainChatOperations({}) }).find(action => action.id === ACTION_CREATE_SESSION);
  const validated = createAction.input.schema.patch({ sessionId: "caller-supplied" });
  assert.equal(validated.errors.sessionId.code, "FIELD_NOT_ALLOWED");
});

test("every session action names its session with one shared definition", async () => {
  const actions = createSessionActions({ sessions: withMainChatOperations({}) });
  const required = { type: "string", noTrim: false, minLength: 1, maxLength: 256, required: true };
  let named = 0;
  for (const action of actions) {
    assert.equal(action.input.mode, "create", action.id);
    const field = action.input.schema.getFieldDefinitions().sessionId;
    if (!field) continue;
    named += 1;
    const optional = { type: "string", noTrim: false, maxLength: 256, required: false };
    assert.deepEqual(field, field.required ? required : optional, action.id);
  }
  assert.ok(named > 20);
  const inspect = actions.find(action => action.id === ACTION_INSPECT_ASSISTANT_ACCESS);
  for (const sessionId of ["", "s".repeat(257)]) {
    const { errors } = await inspect.input.schema.create({ sessionId });
    assert.ok(errors.sessionId, JSON.stringify(sessionId));
  }
});

// Archiving never Saves; the person archived a session holding an unsaved
// starter believing it empty. Colleague must check and say so first.
test("Colleague confirms unsaved work before archiving a session", () => {
  const actions = createSessionActions({ sessions: withMainChatOperations({}) });
  const { description } = actions.find((action) => action.id === ACTION_ARCHIVE_SESSION).extensions.assistant;
  assert.match(description, /Archiving never Saves/u);
  assert.match(description, /first inspect .*vibe64\.sessions\.work\.inspect/u);
  assert.match(description, /how many unsaved changes/u);
  assert.match(description, /only after the user confirms archiving without saving/u);
});

test("typing presence trusts the authenticated request user, never accepts a draft and keeps the project open", async () => {
  const updates = [];
  let activityNotes = 0;
  const sessionPresence = {
    close() {},
    async update(input) {
      updates.push(input);
      return { ok: true, status: "typing" };
    }
  };
  const service = createService({
    project: {
      async createRuntime() {
        return {
          getSession() { throw new Error("Typing must not load full session or agent state"); },
          getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
          store: { async readStatus() { return "active"; } }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    sessionPresence,
    terminals: {
      async noteProjectRuntimeActivity() {
        activityNotes += 1;
        return { ok: true };
      }
    }
  });
  const action = createSessionActions({ sessions: service }).map(underActionPolicy)
    .find((candidate) => candidate.id === ACTION_UPDATE_SESSION_PRESENCE);
  const validated = action.input.schema.create({
    originId: "tab:member-1",
    sequence: 7,
    sessionId: "session-1",
    typing: true
  });
  assert.deepEqual(validated.errors, {});
  const smuggled = action.input.schema.create({
    ...validated.validatedObject,
    actorId: "forged",
    displayName: "Forged",
    draft: "secret"
  });
  for (const field of ["actorId", "displayName", "draft"]) {
    assert.equal(smuggled.errors[field]?.code, "FIELD_NOT_ALLOWED", field);
  }

  const unavailable = await runWithProjectRequestContext({ slug: "shop" }, () => action.execute(validated.validatedObject, {
    requestMeta: { request: {} }
  }));
  assert.deepEqual(unavailable, { ok: true, status: "unavailable" });
  assert.equal(updates.length, 0);
  assert.equal(activityNotes, 0);

  const result = await runWithProjectRequestContext({ slug: "shop" }, () => (
    action.execute(validated.validatedObject, {
      requestMeta: {
        request: {
          vibe64User: {
            preferredName: "John",
            username: "member-1"
          }
        }
      }
    })
  ));
  assert.deepEqual(result, { ok: true, status: "typing" });
  const typingUpdate = {
    actorId: "member-1",
    displayName: "John",
    originId: "tab:member-1",
    projectSlug: "shop",
    sequence: 7,
    sessionId: "session-1",
    typing: true
  };
  assert.deepEqual(updates, [typingUpdate]);
  // Typing is project activity, so idle cleanup leaves the project open.
  assert.equal(activityNotes, 1);

  // Fields past the schema (a direct caller) still never reach presence: the actor is the request's user.
  await runWithProjectRequestContext({ slug: "shop" }, () => action.execute({
    ...validated.validatedObject,
    actorId: "forged",
    displayName: "Forged",
    draft: "secret",
    vibe64User: { preferredName: "Forged", username: "forged" }
  }, { requestMeta: { request: { vibe64User: { preferredName: "John", username: "member-1" } } } }));
  assert.deepEqual(updates, [typingUpdate, typingUpdate]);
  assert.equal(activityNotes, 2);

  const stopped = action.input.schema.create({ originId: "tab:member-1", sequence: 8, sessionId: "session-1", typing: false });
  await runWithProjectRequestContext({ slug: "shop" }, () => action.execute(stopped.validatedObject, {
    requestMeta: { request: { vibe64User: { preferredName: "John", username: "member-1" } } }
  }));
  assert.equal(updates.length, 3);
  assert.equal(activityNotes, 2, "typing stopped is no project activity");
});

test("temporary typing presence requires a saved chat in the requested session", async () => {
  const updates = [];
  const lookups = [];
  let activityNotes = 0;
  const service = createService({
    project: {
      async createRuntime() {
        return {
          getSession() { throw new Error("Typing must not load full session or agent state"); },
          getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
          store: {
            async readStatus() { return "active"; },
            async readSessionConversation(sessionId, conversationId) {
              lookups.push([sessionId, conversationId]);
              return sessionId === "session-1" && conversationId === "saved-chat" ? { conversationId } : null;
            }
          }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    sessionPresence: {
      close() {},
      async update(input) {
        updates.push(input);
        return { ok: true, status: "typing" };
      }
    },
    terminals: {
      async noteProjectRuntimeActivity() {
        activityNotes += 1;
        return { ok: true };
      }
    }
  });
  const action = createSessionActions({ sessions: service }).map(underActionPolicy)
    .find((candidate) => candidate.id === ACTION_UPDATE_SESSION_PRESENCE);
  const context = { requestMeta: { request: { vibe64User: { username: "member", preferredName: "John" } } } };
  for (const [sessionId, conversationId, status] of [
    ["session-1", "saved-chat", "typing"],
    ["session-1", "closed-chat", "unavailable"],
    ["session-2", "saved-chat", "unavailable"]
  ]) {
    const validated = action.input.schema.create({ sessionId, conversationId, originId: "tab:member", sequence: 1, typing: true });
    assert.deepEqual(validated.errors, {});
    const result = await runWithProjectRequestContext({ slug: "shop" }, () => action.execute(validated.validatedObject, context));
    assert.equal(result.status, status);
  }
  assert.equal(lookups.length, 3);
  assert.equal(updates.length, 1);
  assert.equal(activityNotes, 1);
  assert.equal(updates[0].conversationId, "saved-chat");
  assert.equal(updates[0].actorId, "member");
});

test("assistant message action accepts attachment lease ids and display details", () => {
  const action = createSessionActions({ sessions: withMainChatOperations({}) })
    .find((candidate) => candidate.id === ACTION_SEND_AGENT_MESSAGE);
  const attachmentId = "33333333-3333-4333-8333-333333333333";
  const displayAttachments = [{
    fileName: "screenshot.png",
    size: 2048
  }];

  assert.deepEqual(action.input.schema.patch({
    attachmentIds: [attachmentId],
    displayAttachments,
    message: "Inspect this file.",
    sessionId: "session-1"
  }), {
    errors: {},
    validatedObject: {
      attachmentIds: [attachmentId],
      displayAttachments,
      message: "Inspect this file.",
      sessionId: "session-1"
    }
  });
});

test("deferred session changes publish modern top-level realtime events", async () => {
  const events = [];
  const publish = createSessionChangedPublisher({ events: {
    async publish(event) {
      events.push(event);
      return event;
    }
  } });

  await publish("session-1", {
    originId: "tab:test",
    payload: {
      clientRefresh: {
        includeOutputs: true
      }
    },
    reason: "workspace-setup-completed",
    session: {
      revision: 7,
      sessionId: "session-1",
      status: "active"
    }
  });

  assert.equal(events.length, 1);
  assert.equal(events[0].type, "entity.changed");
  assert.equal(events[0].entityId, "session-1");
  assert.equal(events[0].realtime.event, "vibe64.session.changed");
  assert.equal(events[0].realtime.audience, "none", "a change outside any project has no page to reach");
  assert.deepEqual(events[0].realtime.payload, {
    projectSlug: "",
    clientRefresh: {
      includeOutputs: true
    },
    originId: "tab:test",
    reason: "workspace-setup-completed",
    revision: 7,
    sessionId: "session-1",
    status: "active"
  });
  assert.equal(Object.hasOwn(events[0], "meta"), false);
});

test("session publications name the client reads each change invalidates", async () => {
  const events = [];
  const publish = createSessionChangedPublisher({ events: { async publish(event) { events.push(event); } } });
  const refreshFor = async (reason, payload = null) => {
    events.length = 0;
    await publish("session-1", { reason, payload });
    return events[0].realtime.payload.clientRefresh;
  };
  assert.equal(await refreshFor("session-created"), undefined);
  assert.deepEqual(await refreshFor("opencode-server-progress"),
    { includeAccess: false, includeDetail: false, includeList: false });
  assert.deepEqual(await refreshFor("codex-app-server-turn-idle", { clientRefresh: { includeOutputs: true } }),
    { includeDetail: false, includeList: false, includeOutputs: true });
  assert.deepEqual(await refreshFor("agent-terminal-closed"), { includeList: false });
  assert.deepEqual(await refreshFor("claude-stream-message"),
    { includeAccess: false, includeDetail: false, includeList: false });
  assert.deepEqual(await refreshFor("opencode-server-progress", { clientRefresh: { includeList: true } }),
    { includeAccess: false, includeDetail: false, includeList: true });
});

test("session publications use the trusted project context and actions do not republish service completions", async () => {
  const published = [];
  const publish = createSessionChangedPublisher({ events: { async publish(event) { if (event.type === "entity.changed") published.push(event); } } });
  await Promise.all(["project-a", "project-b"].map((slug) => runWithProjectRequestContext({ slug }, async () => {
    await Promise.resolve();
    await publish("same-session-id", { payload: { projectSlug: "untrusted", conversationLogPatch: { text: slug } } });
  })));
  assert.deepEqual(published.map((event) => event.realtime.payload.projectSlug).sort(), ["project-a", "project-b"]);
  for (const action of createSessionActions({ sessions: withMainChatOperations({}) })) {
    assert.deepEqual(action.events ?? [], [], `${action.id} declares no events`);
  }
});

test("conversation history includes the current live snapshot for reconnecting clients", async () => {
  const conversationStream = { revision: 3, messages: [{ messageId: "answer", role: "assistant", text: "Partial", status: "inProgress" }] };
  const service = createService({ terminals: {}, project: { async createRuntime() {
    return {
      async readConversationLogPage(sessionId, options) {
        assert.equal(sessionId, "session-1");
        assert.deepEqual(options, { pageUnit: "messages", limit: 10, beforeTurnId: "" });
        return { turns: [], pagination: { totalTurnCount: 0 } };
      },
      store: { readConversationStream(sessionId) {
        assert.equal(sessionId, "session-1");
        return conversationStream;
      } }
    };
  }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } } });
  const result = await service.readSessionConversationLog("session-1", {});
  assert.equal(result.ok, true);
  assert.equal(result.conversationStream, conversationStream);
  assert.deepEqual(result.conversationLog, []);
});

test("session detail exposes renewal advice from the current thread and durable history", async () => {
  const session = {
    manifest: { createdAt: "2026-08-23T00:00:00.000Z" },
    metadata: {
      agent_context_usage_provider: "codex",
      agent_context_usage_thread_id: "thread-current",
      agent_context_usage_updated_at: "2026-08-24T01:00:00.000Z",
      agent_context_used_tokens: "232560",
      agent_context_window_tokens: "258400",
      agent_identity_conversation_id: "thread-current"
    },
    sessionId: "session-1",
    status: "active"
  };
  const service = createService({
    project: {
      async createRuntime() {
        return {
          async getSession() {
            return session;
          },
          getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
          async readConversationLogPage() {
            return { pagination: { totalTurnCount: 57 }, turns: [] };
          }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async agentSessionState() {
        return { ok: true, status: "idle" };
      }
    }
  });

  const result = await service.inspectSession("session-1");

  assert.equal(result.ok, true);
  assert.equal(result.renewalAdvisory.available, true);
  assert.equal(result.renewalAdvisory.primarySignal, "provider-context");
  assert.equal(result.renewalAdvisory.severity, "soon");
  assert.equal(result.renewalAdvisory.signals.contextUsage.usedTokens, 232560);
  assert.equal(result.renewalAdvisory.signals.conversationTurnCount, 57);
  assert.equal(Object.hasOwn(result, "uiSync"), false);
});

test("archived session detail reads retained history without starting a native provider", async () => {
  const session = { sessionId: "archived-session", status: "archived", metadata: {},
    manifest: { createdAt: "2026-09-25T00:00:00.000Z" } };
  const service = createService({
    project: { async createRuntime() { return {
      async getSession() { return session; },
      getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
      async readConversationLogPage() { return { pagination: { totalTurnCount: 1 }, turns: [] }; }
    }; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    terminals: { async agentSessionState() { assert.fail("Archived source and native history may be gone."); } }
  });
  const result = await service.inspectSession(session.sessionId);
  assert.equal(result.ok, true);
  assert.equal(result.sessionId, session.sessionId);
  assert.equal(result.status, "archived");
  assert.equal(result.agentSession, null);
});

test("session status refreshes do not inspect Git and explicit source health checks remain enforced", async () => {
  const session = {
    manifest: { runtimeKind: "genesis" },
    metadata: sourceMetadata("/workspace", "session-1"),
    sessionId: "session-1",
    status: "active"
  };
  let runtime;
  const service = createService({
    project: {
      async createRuntime(options = {}) {
        runtime = new Vibe64SessionRuntime({
          promptEnvironment: { APP_ENV: "test" },
          inspectSourceByDefault: !options.withoutSource,
          sourceInspectionAvailable: false,
          store: {
            async readSession() { return session; },
            async readConversationLogPage() {
              return { pagination: { totalTurnCount: 3 }, turns: [] };
            }
          }
        });
        return runtime;
      },
      createRuntimeWithoutSource() { return this.createRuntime({ withoutSource: true }); }
    },
    terminals: {
      async agentSessionState(sessionId, context) {
        // Status consumers sharing this runtime must also avoid source inspection.
        const reread = await context.runtime.getSession(sessionId);
        assert.equal(reread.sourceInspection, null);
        return { ok: true, status: "running" };
      }
    }
  });

  for (let refresh = 0; refresh < 2; refresh += 1) {
    const result = await service.inspectSession(session.sessionId);
    assert.equal(result.ok, true);
    assert.equal(result.sourceInspection, null);
    assert.equal(result.sourceReady, true);
    assert.equal(result.agentSession.status, "running");
    await assert.rejects(runtime.assertSourceHealthy(session), {
      code: "vibe64_source_inspection_unavailable"
    });
  }
});

test("assistant messages use the plain message contract", async () => {
  const calls = [];
  const publications = [];
  const runtimeCreations = [];
  const sessionReads = [];
  const session = {
    sessionId: "session-1",
    status: "active"
  };
  const runtime = {
    async getSession(sessionId) {
      assert.equal(sessionId, session.sessionId);
      sessionReads.push("getSession");
      return session;
    },
    async getSessionWithoutSource(sessionId) {
      assert.equal(sessionId, session.sessionId);
      sessionReads.push("getSessionWithoutSource");
      return session;
    },
    async getSessionChange(sessionId) {
      assert.equal(sessionId, session.sessionId);
      sessionReads.push("getSessionChange");
      return session;
    }
  };
  const service = createService({
    project: {
      async createRuntime() {
        runtimeCreations.push("createRuntime");
        return runtime;
      },
      async createRuntimeWithoutSource() {
        runtimeCreations.push("createRuntimeWithoutSource");
        return runtime;
      }
    },
    async publishSessionChanged(...args) {
      publications.push(args);
    },
    terminals: {
      async sendAgentMessage(...args) {
        calls.push(args);
        return {
          delivered: true,
          ok: true
        };
      }
    }
  });

  const result = await service.sendAgentMessage("session-1", {
    attachmentIds: ["33333333-3333-4333-8333-333333333333"],
    displayAttachments: [{
      fileName: "screenshot.png",
      size: 2048
    }],
    displayMessage: "Inspect screenshot.png",
    message: "Inspect /tmp/screenshot.png",
    messageId: "message:test",
    originId: "tab:test"
  });

  assert.deepEqual(calls[0][0], "session-1");
  assert.deepEqual(calls[0][1], {
    attachmentIds: ["33333333-3333-4333-8333-333333333333"],
    displayAttachments: [{
      fileName: "screenshot.png",
      size: 2048
    }],
    displayMessage: "Inspect screenshot.png",
    message: "Inspect /tmp/screenshot.png",
    messageId: "message:test",
    originId: "tab:test"
  });
  assert.equal(result.messageId, "message:test");
  assert.equal(result.ok, true);
  assert.equal(publications.length, 1);
  assert.deepEqual(runtimeCreations, ["createRuntimeWithoutSource"]);
  assert.equal(calls[0][2].runtime, runtime);
  assert.equal(Object.hasOwn(calls[0][2], "session"), false);
  // The message's publication reads only what a session change names.
  assert.deepEqual(sessionReads, ["getSessionChange"]);
});

test("a lesson-sent assistant message reaches the terminal owner as turn metadata", async () => {
  const calls = [];
  const runtime = { async getSession() { return { sessionId: "session-1" }; }, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } };
  const service = createService({
    project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    async publishSessionChanged() {},
    terminals: { async sendAgentMessage(...args) { calls.push(args); return { delivered: true, ok: true }; } }
  });
  await service.sendAgentMessage("session-1", { message: "Make it green", messageId: "message:lesson", messageSource: "lesson" });
  assert.deepEqual(calls[0][1], { message: "Make it green", messageId: "message:lesson", turnMetadata: { source: "lesson" } });
});

test("a message whose project cannot open again is visibly not sent and never reaches the assistant", async () => {
  const calls = [];
  const runtime = { async getSessionWithoutSource() { return { sessionId: "session-1" }; }, async getSessionChange() { return { sessionId: "session-1" }; } };
  const service = createService({
    project: { async createRuntimeWithoutSource() { return runtime; } },
    terminals: {
      async openProjectRuntime(input) {
        calls.push(["open", input.reason]);
        throw Object.assign(new Error("The project is still closing."), { code: "vibe64_project_cleanup_unfinished", status: 409 });
      },
      async sendAgentMessage() { calls.push(["send"]); return { delivered: true, ok: true }; }
    }
  });
  const result = await service.sendAgentMessage("session-1", { message: "Make it green", messageId: "message:closed" });
  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_project_cleanup_unfinished");
  assert.match(result.error, /could not open, so the message was not sent/u);
  assert.equal(result.messageId, "message:closed");
  assert.deepEqual(calls, [["open", "chat-message"]]);
});

test("empty assistant messages fail without starting a provider turn", async () => {
  const service = createService({
    project: {},
    terminals: {}
  });

  assert.deepEqual(await service.sendAgentMessage("session-1", {
    message: "  "
  }), {
    code: "vibe64_agent_message_input_required",
    error: "Assistant messages require text.",
    ok: false
  });
  assert.equal(Object.hasOwn(service, "broadcastComposerDraft"), false);
  assert.equal(Object.hasOwn(service, "readComposerDraft"), false);
});

test("Main browser delivery preserves original owner-conflict recovery scalars without private results", async () => {
  const target = { projectSlug: "test-project", sessionId: "session-1" };
  const calls = [];
  let result = {
    ok: false, delivered: false, code: "vibe64_agent_turn_owner_conflict",
    error: "This assistant turn belongs to another user. Your message will be sent when that turn finishes.",
    operationOutcome: "active_turn_owned_by_another_user", retryable: true, refreshRecommended: true,
    threadId: "private-thread", turnId: "private-turn", session: { metadata: { private: true } }
  };
  const expected = { ok: false, delivered: false, code: result.code, error: result.error,
    operationOutcome: result.operationOutcome, retryable: true, refreshRecommended: true };
  const conversations = createMainBrowserConversations({
    inspectHeldMessage: noHeldMessage,
    actions: { async execute(request) {
      calls.push(request);
      if (request.actionId === ACTION_READ_CONVERSATION_CONTEXT) return { actor: { id: "owner" } };
      assert.equal(request.actionId, ACTION_SEND_AGENT_MESSAGE);
      return result;
    } },
    terminals: { openBrowserConversation() { assert.fail("Projecting an action result must not inspect or dispatch another native turn."); } }
  });
  const conversation = await conversations.open({ id: mainConversationId(target), context: { surface: "app", channel: "internal" } });
  const input = { messageId: "owner-conflict", text: "Keep my original request", data: { originId: "original-tab" }, steer: true };
  assert.deepEqual(await conversation.send(input), expected);
  assert.deepEqual(calls.map(call => call.actionId), [ACTION_READ_CONVERSATION_CONTEXT,
    ACTION_READ_CONVERSATION_CONTEXT, ACTION_SEND_AGENT_MESSAGE]);
  assert.deepEqual(calls.at(-1).input, { ...target, messageId: input.messageId, message: input.text,
    originId: input.data.originId, submissionKind: "steer" });

  result = { ok: false, delivered: false, error: "Do not reinterpret malformed optional fields.",
    operationOutcome: true, retryable: "true", refreshRecommended: { private: true } };
  assert.deepEqual(await conversation.send(input), { ok: false, delivered: false, error: result.error });
});

test("Main browser plain messages leave the turn expectation to Routing; explicit steering keeps it", async () => {
  const target = { projectSlug: "test-project", sessionId: "session-1" };
  const sent = [];
  const conversations = createMainBrowserConversations({
    inspectHeldMessage: noHeldMessage,
    actions: { async execute(request) {
      if (request.actionId === ACTION_READ_CONVERSATION_CONTEXT) return { actor: { id: "owner" } };
      sent.push(request.input);
      return { ok: true, delivered: true, messageId: request.input.messageId };
    } },
    terminals: { openBrowserConversation() { assert.fail("Sending must not open a native turn directly."); } }
  });
  const conversation = await conversations.open({ id: mainConversationId(target), context: { surface: "app", channel: "internal" } });
  await conversation.send({ messageId: "plain", text: "But wait let me save first" });
  await conversation.send({ messageId: "steer", text: "Also check tests", steer: true });
  assert.equal(Object.hasOwn(sent[0], "submissionKind"), false, "a running turn must not bounce the person's message");
  assert.equal(sent[1].submissionKind, "steer");
});

test("Main and temporary browser Cancel reach their chat's cancel without opening the native conversation", async () => {
  const target = { projectSlug: "test-project", sessionId: "session-1" };
  const calls = [];
  const conversations = createMainBrowserConversations({
    inspectHeldMessage: noHeldMessage,
    actions: { async execute(request) {
      assert.equal(request.actionId, ACTION_READ_CONVERSATION_CONTEXT);
      return { actor: { id: "owner" }, user: { id: "owner" }, project: { projectSlug: target.projectSlug } };
    } },
    terminals: {
      openBrowserConversation() { assert.fail("Cancel must not open or wait on the native conversation."); },
      openTemporaryBrowserConversation() { assert.fail("Cancel must not open or wait on the native conversation."); },
      async cancelAgentMessage(sessionId, input, options) {
        calls.push({ chat: "main", sessionId, input, actor: options.browserAuthority.actorId });
        return { ok: true, cancelled: true, messageId: input.messageId, interrupted: false };
      },
      async cancelTemporaryConversationMessage(sessionId, input, options) {
        calls.push({ chat: "temporary", sessionId, input, actor: options.browserAuthority.actorId });
        return { ok: true, cancelled: true, messageId: input.messageId, interrupted: true };
      }
    }
  });
  const main = await conversations.open({ id: mainConversationId(target), context: { surface: "app", channel: "internal" } });
  assert.deepEqual(await main.cancelDelivery({ messageId: "unconfirmed" }),
    { ok: true, cancelled: true, messageId: "unconfirmed", interrupted: false });
  const temporary = await conversations.open({ id: temporaryConversationId({ ...target, conversationId: "chat" }),
    context: { surface: "app", channel: "internal" } });
  assert.deepEqual(await temporary.cancelDelivery({ messageId: "pending" }),
    { ok: true, cancelled: true, messageId: "pending", interrupted: true });
  assert.deepEqual(calls, [
    { chat: "main", sessionId: "session-1", input: { messageId: "unconfirmed" }, actor: "owner" },
    { chat: "temporary", sessionId: "session-1", input: { conversationId: "chat", messageId: "pending" }, actor: "owner" }
  ]);
});

test("failed assistant delivery is published as failed, not accepted", async () => {
  const publications = [];
  const session = {
    sessionId: "session-1",
    status: "active"
  };
  const service = createService({
    project: {
      async createRuntime() {
        return {
          async getSession() {
            return session;
          },
          getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    async publishSessionChanged(...args) {
      publications.push(args);
    },
    terminals: {
      async sendAgentMessage() {
        return {
          code: "codex_thread_reconciliation_failed",
          error: "Codex thread reconciliation failed.",
          ok: false
        };
      }
    }
  });

  const result = await service.sendAgentMessage("session-1", {
    message: "Continue the import.",
    messageId: "message:test"
  });

  assert.equal(result.error, "Codex thread reconciliation failed.");
  assert.equal(result.ok, false);
  assert.equal(publications[0][1].reason, "session-agent-message-failed");
});

test("session work inspection includes the durable native Save operation", async () => {
  const service = createService({
    project: {
      async createRuntime() {
        return {
          async getSession() {
            return { sessionId: "session-1", status: "active" };
          },
          getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
          store: {
            async listSessionConversations() { return []; },
            async readBackgroundTask(sessionId, taskId) {
              assert.equal(sessionId, "session-1");
              assert.ok(["save-work", "update-session"].includes(taskId));
              return { id: taskId, status: "ready" };
            }
          }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async inspectSessionWork(sessionId) {
        assert.equal(sessionId, "session-1");
        return { canonicalCommit: "abc123", unsaved: true };
      }
    }
  });

  const result = await service.inspectSessionWork("session-1", {});
  assert.equal(result.ok, true);
  assert.equal(result.unsaved, true);
  assert.equal(result.activeOperation, null);
  assert.deepEqual(result.operation, { id: "save-work", status: "ready" });
  assert.deepEqual(result.updateOperation, { id: "update-session", status: "ready" });
});

test("session work inspection names a repository AI task while it runs, with the reason Save and Update wait for it", async () => {
  let conversations = [
    { conversationId: "temporary-1", task: { active: true, repository: false, title: "Fix tests" } },
    { conversationId: "temporary-2", task: { active: true, repository: true, title: "Fix Update" } }
  ];
  const service = createService({
    project: {
      async createRuntime() {
        return {
          async getSession() { return { sessionId: "session-1", status: "active" }; },
          getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
          store: {
            async listSessionConversations() { return conversations; },
            async readBackgroundTask(_sessionId, taskId) {
              return taskId === "update-session" ? { id: taskId, code: "vibe64_session_update_conflict", status: "failed" } : null;
            }
          }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async inspectSessionWork() { return { unsaved: true }; }
    }
  });

  const running = await service.inspectSessionWork("session-1", {});
  assert.deepEqual(running.repositoryAiTask, { message: "Fix Update is still running. Wait for it to finish first.", title: "Fix Update" });
  conversations = [{ conversationId: "temporary-2", task: { active: false, repository: true, title: "Fix Update" } }];
  const ended = await service.inspectSessionWork("session-1", {});
  assert.equal(Object.hasOwn(ended, "repositoryAiTask"), false, "an ended task no longer holds the session");
});

test("overlapping work reads share one inspection only for the same project and source version", async () => {
  let projectRoot = "/project-a";
  let canonicalCommit = "canonical-a";
  const inspections = [];
  const service = createService({
    project: {
      async createRuntime() {
        return {
          stateRoot: projectRoot,
          async getSession(sessionId) {
            return { sessionId, metadata: { canonical_commit: canonicalCommit }, status: "active" };
          },
          getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
          store: { async listSessionConversations() { return []; }, async readBackgroundTask() { return null; } }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      inspectSessionWork(sessionId, { runtime }) {
        return new Promise((resolve, reject) => {
          inspections.push({ projectRoot: runtime.stateRoot, reject, resolve, sessionId });
        });
      }
    }
  });
  const tabs = Array.from({ length: 6 }, () => service.inspectSessionWork("session-1", {}));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(inspections.length, 1);

  projectRoot = "/project-b";
  const otherProject = service.inspectSessionWork("session-1", {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(inspections.length, 2);
  assert.equal(inspections[1].projectRoot, "/project-b");

  projectRoot = "/project-a";
  canonicalCommit = "canonical-new";
  const changedSource = service.inspectSessionWork("session-1", {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(inspections.length, 3);
  inspections[0].resolve({ unsaved: true });
  inspections[1].resolve({ unsaved: false });
  inspections[2].resolve({ unsaved: false });
  assert.ok((await Promise.all(tabs)).every((result) => result.ok && result.unsaved));
  assert.equal((await otherProject).unsaved, false);
  assert.equal((await changedSource).unsaved, false);

  const failed = service.inspectSessionWork("session-1", {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(inspections.length, 4, "Completed reads must not be cached.");
  inspections[3].reject(new Error("Inspection failed"));
  assert.equal((await failed).ok, false);
  const retry = service.inspectSessionWork("session-1", {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(inspections.length, 5, "Failed reads must not be cached.");
  inspections[4].resolve({ unsaved: true });
  assert.equal((await retry).unsaved, true);
});

test("session work inspection returns operations read after repository inspection", async () => {
  let saveTask = {
    id: "save-work",
    message: "Reconciling the session onto the saved commit.",
    status: "running",
    updatedAt: "2026-08-21T09:26:37.991Z"
  };
  const updateTask = { id: "update-session", status: "ready" };
  const service = createService({
    project: {
      async createRuntime() {
        return {
          async getSession() {
            return { sessionId: "session-1", status: "active" };
          },
          getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
          store: {
            async listSessionConversations() { return []; },
            async readBackgroundTask(_sessionId, taskId) {
              return taskId === "save-work" ? saveTask : updateTask;
            },
            async writeBackgroundTaskEvent(_sessionId, _taskId, { patch }) {
              return { ...saveTask, ...patch };
            }
          }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async requireAssistantAccess() {
        return { ok: true };
      },
      // The running Save still holds the session, so its recovery is refused for now.
      async recoverSessionWorkSave() {
        throw Object.assign(new Error("Another assistant operation is starting."), {
          code: "vibe64_agent_write_mode_busy",
          retryable: true
        });
      },
      async inspectSessionWork() {
        saveTask = {
          id: "save-work",
          message: "Session work was saved.",
          status: "ready",
          updatedAt: "2026-08-21T09:26:55.716Z"
        };
        return { canonicalCommit: "saved", unsaved: false };
      }
    }
  });

  const result = await service.inspectSessionWork("session-1", {});

  assert.equal(result.ok, true);
  assert.equal(result.unsaved, false);
  assert.deepEqual(result.operation, saveTask);
});

test("work inspection reconciles an interrupted published Save exactly once", async () => {
  const writes = [];
  const metadata = [];
  const runningTask = {
    checkpointCommit: "checkpoint",
    checkpointTree: "tree",
    expectedCanonicalCommit: "old",
    id: "save-work",
    operationId: "save-1",
    proposedCommit: "saved",
    status: "running"
  };
  let saveTask = runningTask;
  const runtime = {
    async getSession() {
      return { sessionId: "session-1", status: "active" };
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask(_sessionId, taskId) {
        return taskId === "save-work"
          ? saveTask
          : { id: "update-session", status: "ready" };
      },
      async writeBackgroundTaskEvent(_sessionId, _taskId, input) {
        writes.push(input);
        saveTask = { ...saveTask, ...input.patch, events: [input.event] };
        return saveTask;
      },
      async writeMetadataValue(...args) {
        metadata.push(args);
      }
    }
  };
  let recoverCalls = 0;
  const retired = [];
  const service = createService({
    project: {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async inspectSessionWork() {
        return { unsaved: false };
      },
      async recoverSessionWorkSave(_sessionId, input) {
        recoverCalls += 1;
        assert.equal(input.recovery, runningTask);
        return {
          reconciled: true,
          saveCommit: "saved",
          status: "saved"
        };
      },
      async retireSessionWorkSave(_sessionId, input) {
        assert.equal(saveTask.status, "ready", "the recovered outcome is recorded before retirement");
        retired.push(input.operationId);
      }
    }
  });

  const result = await service.inspectSessionWork("session-1", {});
  assert.equal(result.ok, true);
  assert.equal(result.operation.status, "ready");
  assert.equal(recoverCalls, 1);
  assert.deepEqual(retired, ["save-1"]);
  assert.deepEqual(metadata, [
    ["session-1", "canonical_commit", "saved"],
    ["session-1", "base_commit", "saved"]
  ]);
  assert.equal(writes[0].event.kind, "save-recovered");
});

// After a restart several pages and the AI read a session's work at once. Each read found the same interrupted Save
// and Update and recovered them again: the second recovery, its refs already retired, recorded "save-recovery-failed"
// over the first one's outcome, and the Update's workspace was prepared twice.
test("overlapping work inspections recover an interrupted Save and Update once, and keep that outcome", async () => {
  const tasks = {
    "save-work": { id: "save-work", operationId: "save-1", proposedCommit: "saved", status: "running" },
    "update-session": { id: "update-session", operationId: "update-1", stage: "prepared", status: "running" }
  };
  let saveReads = 0;
  const runtime = {
    async getSession() { return { sessionId: "session-1", status: "active" }; },
    getSessionChange(sessionId) { return this.getSession(sessionId); },
    getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask(_sessionId, taskId) {
        if (taskId === "save-work") saveReads += 1;
        return tasks[taskId] || null;
      },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) {
        if (input.shouldWrite && !input.shouldWrite({ previous: tasks[taskId] })) return tasks[taskId];
        tasks[taskId] = { ...tasks[taskId], ...input.patch, events: [input.event] };
        return tasks[taskId];
      },
      async writeMetadataValue() {}
    }
  };
  // The repository write lock serialises recoveries; the first holds it until both inspections have asked.
  const lock = Promise.withResolvers();
  const recovered = { save: 0, update: 0 };
  let prepared = 0;
  const service = createService({
    project: { async createRuntimeWithoutSource() { return runtime; } },
    setupRunner: { async start() { prepared += 1; return { completion: null }; } },
    terminals: {
      async inspectSessionWork() { return { unsaved: false }; },
      async recoverSessionWorkSave() {
        recovered.save += 1;
        await lock.promise;
        if (recovered.save > 1) {
          throw Object.assign(new Error("No prepared publication was found."), { code: "vibe64_session_save_interrupted_retryable" });
        }
        return { reconciled: true, saveCommit: "saved", status: "saved" };
      },
      async recoverSessionWorkUpdate() {
        recovered.update += 1;
        if (recovered.update > 1) throw new Error("The update's checkpoint is gone.");
        return { canonicalCommit: "canonical-new", reconciled: true, status: "updated" };
      }
    }
  });

  const first = service.inspectSessionWork("session-1");
  const second = service.inspectSessionWork("session-1");
  // Both inspections have read the Save and the first recovery has re-read it (or, without the shared recovery, both
  // recover); one more turn lets the second inspection's read reach recovery, which it does without waiting.
  for (let turns = 0; saveReads < 3 && recovered.save < 2; turns += 1) {
    assert.ok(turns < 1000, `the inspections never reached recovery: ${saveReads} Save reads, recovered ${JSON.stringify(recovered)}`);
    await new Promise(resolve => setImmediate(resolve));
  }
  await new Promise(resolve => setImmediate(resolve));
  lock.resolve();
  const results = await Promise.all([first, second]);
  for (const result of results) {
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.operation.status, "ready");
    assert.equal(result.updateOperation.status, "ready");
  }
  assert.deepEqual(recovered, { save: 1, update: 1 });
  assert.equal(prepared, 1);
  assert.equal(tasks["save-work"].status, "ready");
  assert.equal(tasks["update-session"].status, "ready");
});

// A session whose Save and Update records the recovery tests change underneath, through `staleReads` (the record a
// read that began before a recovery recorded still returns) and the terminals' recover functions.
function workRecoveryHarness({ recoverSave, recoverUpdate, saveTask, updateTask }) {
  const tasks = { "save-work": saveTask, "update-session": updateTask };
  const staleReads = {};
  const recovered = { save: 0, update: 0 };
  const harness = { prepared: 0, recovered, staleReads, tasks };
  const runtime = {
    async getSession() { return { sessionId: "session-1", status: "active" }; },
    getSessionChange(sessionId) { return this.getSession(sessionId); },
    getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask(_sessionId, taskId) {
        const stale = staleReads[taskId];
        delete staleReads[taskId];
        return stale || tasks[taskId] || null;
      },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) {
        const previous = tasks[taskId] || { events: [], id: taskId };
        if (input.shouldWrite && !input.shouldWrite({ previous })) return previous;
        tasks[taskId] = { ...previous, ...input.patch, events: [...(previous.events || []), input.event] };
        return tasks[taskId];
      },
      async writeMetadataValue() {}
    }
  };
  harness.service = createService({
    project: { async createRuntimeWithoutSource() { return runtime; } },
    setupRunner: { async start() { harness.prepared += 1; return { completion: null }; } },
    terminals: {
      async inspectSessionWork() { return { unsaved: false }; },
      async recoverSessionWorkSave() {
        recovered.save += 1;
        return recoverSave(tasks);
      },
      async recoverSessionWorkUpdate() {
        recovered.update += 1;
        return recoverUpdate(tasks);
      },
      async retireSessionWorkSave() {}
    }
  });
  return harness;
}

// A read that began before an ended recovery recorded its outcome still finds the interrupted operation; recovering it
// again found its refs already retired.
test("a work inspection that finds an interrupted Save and Update after their recovery ended gets the recorded outcome", async () => {
  const runningSave = { id: "save-work", operationId: "save-1", proposedCommit: "saved", status: "running" };
  const runningUpdate = { id: "update-session", operationId: "update-1", stage: "prepared", status: "running" };
  const harness = workRecoveryHarness({
    recoverSave() {
      if (harness.recovered.save > 1) {
        throw Object.assign(new Error("No prepared publication was found."), { code: "vibe64_session_save_interrupted_retryable" });
      }
      return { reconciled: true, saveCommit: "saved", status: "saved" };
    },
    recoverUpdate() {
      if (harness.recovered.update > 1) throw new Error("The update's checkpoint is gone.");
      return { canonicalCommit: "canonical-new", reconciled: true, status: "updated" };
    },
    saveTask: runningSave,
    updateTask: runningUpdate
  });

  const first = await harness.service.inspectSessionWork("session-1");
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.deepEqual(harness.recovered, { save: 1, update: 1 });

  harness.staleReads["save-work"] = runningSave;
  harness.staleReads["update-session"] = runningUpdate;
  const later = await harness.service.inspectSessionWork("session-1");
  assert.equal(later.ok, true, JSON.stringify(later));
  assert.deepEqual(harness.recovered, { save: 1, update: 1 });
  assert.equal(harness.prepared, 1);
  assert.equal(later.operation.status, "ready");
  assert.equal(later.updateOperation.status, "ready");
  assert.deepEqual(harness.tasks["save-work"].events.map(event => event.kind), ["save-recovered"]);
  assert.deepEqual(harness.tasks["update-session"].events.map(event => event.kind), ["update-recovered"]);
});

// While a Save recovery runs, a new Save may start or another recovery record first; the recovery's own outcome, or
// its failure, must not replace that record.
test("a Save recovery whose record changed underneath it leaves the new record as it is", async () => {
  for (const outcome of ["recovered", "failed"]) {
    const harness = workRecoveryHarness({
      recoverSave(tasks) {
        tasks["save-work"] = { id: "save-work", operationId: "save-2", status: "running" };
        if (outcome === "failed") throw new Error("Interrupted Save needs attention.");
        return { reconciled: true, saveCommit: "saved", status: "saved" };
      },
      recoverUpdate() { assert.fail("No Update was interrupted."); },
      saveTask: { id: "save-work", operationId: "save-1", proposedCommit: "saved", status: "running" },
      updateTask: { id: "update-session", operationId: "update-0", status: "ready" }
    });

    const result = await harness.service.inspectSessionWork("session-1");
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(harness.recovered.save, 1, outcome);
    assert.deepEqual(harness.tasks["save-work"], { id: "save-work", operationId: "save-2", status: "running" }, outcome);
  }
});

// An Update recovery whose record changed underneath it records nothing and prepares no workspace: the newer Update,
// or the recovery that recorded first, owns the workspace.
test("an Update recovery whose record changed underneath it leaves the new record and prepares no workspace", async () => {
  for (const outcome of ["recovered", "failed"]) {
    const harness = workRecoveryHarness({
      recoverSave() { assert.fail("No Save was interrupted."); },
      recoverUpdate(tasks) {
        tasks["update-session"] = { id: "update-session", operationId: "update-2", status: "running" };
        if (outcome === "failed") throw new Error("The update's checkpoint is gone.");
        return { canonicalCommit: "canonical-new", reconciled: true, status: "updated" };
      },
      saveTask: { id: "save-work", operationId: "save-0", status: "ready" },
      updateTask: { id: "update-session", operationId: "update-1", stage: "prepared", status: "running" }
    });

    const result = await harness.service.inspectSessionWork("session-1");
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(harness.recovered.update, 1, outcome);
    assert.equal(harness.prepared, 0, outcome);
    assert.deepEqual(harness.tasks["update-session"], { id: "update-session", operationId: "update-2", status: "running" }, outcome);
  }
});

test("unknown Save publication survives failed recovery and service restart without another push", async () => {
  let task = { id: "save-work", operationId: "uncertain-save", status: "failed",
    stage: "publishing", code: "local_cache_write_failed", error: "local write failed after push" };
  const metadata = {};
  let reachable = false;
  let unpublished = false;
  let recoveryCalls = 0;
  let saves = 0;
  const runtime = {
    async getSession() { return { sessionId: "session-1", status: "active", metadata: { ...metadata } }; },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask(_id, key) { return key === "save-work" ? task : null; },
      async writeBackgroundTaskEvent(_id, _key, { patch }) { task = { ...task, ...patch }; return task; },
      async writeMetadataValue(_id, key, value) { metadata[key] = value; }
    }
  };
  const restart = () => createService({ project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } }, terminals: {
    async inspectSessionWork() { return { unsaved: false }; },
    async saveSessionWork() { saves++; throw new Error("An uncertain operation must not be overwritten."); },
    async recoverSessionWorkSave(_id, { recovery }) {
      recoveryCalls++;
      assert.equal(recovery.operationId, "uncertain-save");
      if (unpublished) throw Object.assign(new Error("No prepared publication was found."), {
        code: "vibe64_session_save_interrupted_retryable", retryable: true
      });
      if (!reachable) throw Object.assign(new Error("remote unavailable"), { code: "vibe64_session_save_publication_unknown" });
      return { saveCommit: "saved", reconciled: true, status: "saved" };
    }
  } });
  const first = await restart().inspectSessionWork("session-1", {});
  assert.equal(first.operation.code, "vibe64_session_save_publication_unknown");
  assert.equal(first.operation.status, "failed");
  assert.equal((await restart().saveSessionWork("session-1", {})).code, "vibe64_session_save_publication_unknown");
  assert.equal(saves, 0);
  assert.deepEqual(metadata, {});
  reachable = true;
  const resumed = restart();
  const recovered = await resumed.inspectSessionWork("session-1", {});
  assert.equal(recovered.operation.status, "ready");
  assert.equal(recovered.operation.code, "");
  assert.deepEqual(metadata, { canonical_commit: "saved", base_commit: "saved" });
  await resumed.inspectSessionWork("session-1", {});
  assert.equal(recoveryCalls, 3, "a confirmed recovery is not repeated");
  assert.equal(saves, 0);
  unpublished = true;
  task = { id: "save-work", operationId: "uncertain-save", status: "failed", stage: "publishing",
    code: "vibe64_pull_request_required", error: "GitHub requires a pull request." };
  const originalRejection = { ...task };
  const rejected = await restart().inspectSessionWork("session-1", {});
  assert.deepEqual(rejected.operation, originalRejection,
    "a verifier proving no publication must preserve the original actionable rejection");
  assert.equal(saves, 0);
  task = { ...task, code: "vibe64_session_save_publication_unknown", error: "remote was unavailable" };
  const notPublished = await restart().inspectSessionWork("session-1", {});
  assert.equal(notPublished.operation.code, "vibe64_session_save_interrupted_retryable",
    "fresh proof of no publication must clear an unknown outcome and allow a deliberate retry");
  assert.equal(notPublished.operation.retryable, true);
});

test("work inspection recovers an interrupted prepared Update and advances its base once", async () => {
  const writes = [];
  const metadata = [];
  const runningUpdate = {
    canonicalCommit: "canonical-new",
    checkpointCommit: "checkpoint",
    checkpointTree: "tree",
    id: "update-session",
    mergedCommit: "merged",
    mergedTree: "merged-tree",
    oldHead: "old-head",
    oldIndexTree: "old-index",
    operationId: "update-1",
    stage: "prepared",
    status: "running"
  };
  let updateTask = runningUpdate;
  const runtime = {
    async getSession() {
      return { sessionId: "session-1", status: "active" };
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask(_sessionId, taskId) {
        return taskId === "update-session"
          ? updateTask
          : { id: "save-work", status: "ready" };
      },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) {
        writes.push([taskId, input]);
        updateTask = { ...updateTask, ...input.patch, events: [input.event], id: taskId };
        return updateTask;
      },
      async writeMetadataValue(...args) {
        metadata.push(args);
      }
    }
  };
  let recoverCalls = 0;
  let prepareCalls = 0;
  const service = createService({
    project: {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    setupRunner: {
      async start() {
        prepareCalls += 1;
        assert.equal(updateTask.status, "ready");
        return { completion: null, state: { status: "succeeded" } };
      }
    },
    terminals: {
      async requireAssistantAccess() {
        return { ok: true };
      },
      async inspectSessionWork() {
        return { unsaved: true };
      },
      async recoverSessionWorkUpdate(_sessionId, input) {
        recoverCalls += 1;
        assert.equal(input.recovery, runningUpdate);
        return {
          canonicalCommit: "canonical-new",
          reconciled: true,
          status: "updated"
        };
      }
    }
  });

  const result = await service.inspectSessionWork("session-1", {});
  assert.equal(result.ok, true);
  assert.equal(result.updateOperation.status, "ready");
  assert.equal(recoverCalls, 1);
  assert.deepEqual(metadata, [
    ["session-1", "canonical_commit", "canonical-new"],
    ["session-1", "base_commit", "canonical-new"]
  ]);
  assert.equal(writes[0][0], "update-session");
  assert.equal(writes[0][1].event.kind, "update-recovered");
  await service.inspectSessionWork("session-1", {});
  assert.equal(recoverCalls, 1);
  assert.equal(prepareCalls, 1);
});

test("work inspection observes a live Save without mistaking it for an interrupted operation", async () => {
  let backgroundTask = { id: "save-work", status: "ready" };
  let continueSave;
  let saveStarted;
  const saveStartedPromise = new Promise((resolve) => {
    saveStarted = resolve;
  });
  const continueSavePromise = new Promise((resolve) => {
    continueSave = resolve;
  });
  const runtime = {
    async getSession() {
      return { sessionId: "session-1", status: "active" };
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async listSessionSummaries() {
      return [{ sessionId: "session-1", status: "active" }];
    },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask(_sessionId, taskId) {
        return taskId === "save-work"
          ? backgroundTask
          : { id: taskId, status: "ready" };
      },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) {
        backgroundTask = {
          ...backgroundTask,
          ...input.patch,
          events: [...(backgroundTask.events || []), input.event],
          id: taskId
        };
        return backgroundTask;
      },
      async writeMetadataValue() {}
    }
  };
  let recoveryCalls = 0;
  const service = createService({
    project: {
      async readCurrentProject() { return { slug: "test-project", repository: { mode: "managed_git", defaultBranch: "main" } }; },
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async requireAssistantAccess() {
        return { ok: true };
      },
      async inspectSessionWork() {
        return { unsaved: true };
      },
      async recoverSessionWorkSave() {
        recoveryCalls += 1;
        throw new Error("A live Save must not be recovered.");
      },
      async saveSessionWork(_sessionId, input) {
        await input.onRepositoryWriteAcquired();
        saveStarted();
        await continueSavePromise;
        return {
          reconciled: true,
          saveCommit: "saved",
          status: "saved"
        };
      }
    }
  });

  const saving = service.saveSessionWork("session-1", {});
  await saveStartedPromise;
  const inspected = await service.inspectSessionWork("session-1", {});
  assert.equal(inspected.operation.status, "running");
  assert.deepEqual(inspected.activeOperation, {
    kind: "save",
    operationId: inspected.operation.operationId
  });
  assert.equal(recoveryCalls, 0);

  continueSave();
  const saved = await saving;
  assert.equal(saved.ok, true);
  assert.equal(saved.operation.status, "ready");
  const afterSave = await service.inspectSessionWork("session-1", {});
  assert.equal(afterSave.activeOperation, null);
});

test("members can Save and create pull requests independently of AI access", async () => {
  const taskEvents = [];
  const metadataWrites = [];
  let saveCalls = 0;
  const retired = [];
  const denied = new Error("Only the workspace owner can use this personal AI connection.");
  denied.code = "vibe64_assistant_owner_required";
  denied.statusCode = 403;
  const runtime = {
    async getSession() {
      return { agentRuns: [], sessionId: "session-1", status: "active" };
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async listSessionSummaries() { return []; },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask() { return null; },
      async writeBackgroundTaskEvent(...args) {
        taskEvents.push(args);
        return args[2].patch;
      },
      async writeMetadataValue(...args) {
        metadataWrites.push(args);
      }
    }
  };
  const service = createService({
    project: {
      async readCurrentProject() { return { slug: "test-project", repository: { mode: "managed_git", defaultBranch: "main" } }; },
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async requireAssistantAccess() {
        throw denied;
      },
      async saveSessionWork(_sessionId, input) {
        assert.equal(input.vibe64User.username, "member");
        await input.onRepositoryWriteAcquired();
        saveCalls += 1;
        return { reconciled: true, saveCommit: "member-save", status: "saved" };
      },
      async retireSessionWorkSave(_sessionId, input) {
        // The prepared ref is retired only after the outcome is recorded.
        assert.equal(taskEvents.at(-1)[2].patch.status, "ready");
        retired.push(input.operationId);
      },
      async createSessionPullRequest(_sessionId, input) {
        assert.equal(input.vibe64User.username, "member");
        assert.equal(input.title, "Member changes");
        return { ok: true, pullRequest: { number: 12 } };
      }
    }
  });

  const result = await service.saveSessionWork("session-1", {
    vibe64User: { username: "member", role: "member" }
  });

  assert.equal(result.ok, true, result.error);
  assert.equal(saveCalls, 1);
  assert.equal(taskEvents.at(-1)[2].patch.status, "ready");
  assert.ok(taskEvents[0][2].patch.operationId);
  assert.deepEqual(retired, [taskEvents[0][2].patch.operationId]);
  assert.deepEqual(metadataWrites, [
    ["session-1", "canonical_commit", "member-save"],
    ["session-1", "base_commit", "member-save"]
  ]);
  const published = await service.createSessionPullRequest("session-1", {
    title: "Member changes", vibe64User: { username: "member", role: "member" }
  }, {});
  assert.equal(published.ok, true, published.error);
  assert.equal(published.pullRequest.number, 12);
});

test("Save authority races become a ready update requirement rather than an AI failure", async () => {
  let backgroundTask = { id: "save-work", status: "ready" };
  const publications = [];
  const runtime = {
    async getSession() {
      return { sessionId: "session-1", status: "active" };
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask() { return null; },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) {
        backgroundTask = {
          ...backgroundTask,
          ...input.patch,
          events: [...(backgroundTask.events || []), input.event],
          id: taskId
        };
        return backgroundTask;
      }
    }
  };
  const service = createService({
    project: {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    async publishSessionChanged(_sessionId, change) {
      publications.push(change);
    },
    terminals: {
      async requireAssistantAccess() {
        return { ok: true };
      },
      async saveSessionWork(_sessionId, input) {
        await input.onRepositoryWriteAcquired();
        const error = new Error("The saved project changed. Update this session (rebase).");
        error.code = "vibe64_session_save_update_required";
        error.details = {
          canonicalCommit: "new",
          reconciledCommit: "old",
          updateRequired: true
        };
        throw error;
      }
    }
  });

  const result = await service.saveSessionWork("session-1", {});
  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_session_save_update_required");
  assert.equal(backgroundTask.status, "ready");
  assert.equal(backgroundTask.updateRequired, true);
  assert.equal(Object.hasOwn(backgroundTask, "error"), false);
  assert.equal(backgroundTask.events.at(-1).kind, "save-update-required");
  assert.equal(publications.at(-1).reason, "session-save-update-required");
});

test("a started Save that finds nothing to save records a note, not a failure the session needs help with", async () => {
  let backgroundTask = { id: "save-work", status: "ready" };
  const publications = [];
  const runtime = {
    async getSession() {
      return { sessionId: "session-1", status: "active" };
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask() { return null; },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) {
        backgroundTask = { ...backgroundTask, ...input.patch, events: [...(backgroundTask.events || []), input.event], id: taskId };
        return backgroundTask;
      }
    }
  };
  const service = createService({
    project: {
      async createRuntime() { return runtime; },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    async publishSessionChanged(_sessionId, change) { publications.push(change); },
    terminals: {
      async requireAssistantAccess() { return { ok: true }; },
      async saveSessionWork(_sessionId, input) {
        await input.onRepositoryWriteAcquired();
        const error = new Error("This session has no work to save.");
        error.code = "vibe64_session_save_no_changes";
        throw error;
      }
    }
  });

  const result = await service.saveSessionWork("session-1", {});
  // Its callers (the session's AI, automatic save) still learn there was nothing to save.
  assert.deepEqual([result.ok, result.code], [false, "vibe64_session_save_no_changes"]);
  assert.equal(backgroundTask.status, "ready", "nothing to save is not a failed Save");
  assert.equal(backgroundTask.code, "vibe64_session_save_no_changes");
  assert.equal(Object.hasOwn(backgroundTask, "error"), false);
  assert.equal(backgroundTask.events.at(-1).kind, "save-no-changes");
  assert.equal(backgroundTask.events.at(-1).status, "ready");
  assert.match(backgroundTask.events.at(-1).message, /^Nothing to save: this session has no unsaved work\./);
  assert.equal(sessionWorkProblem({ operation: backgroundTask }), null, "the session's tab does not say its repository needs help");
  assert.equal(publications.at(-1).reason, "session-save-completed");
});

test("native Save persists bounded progress and advances the session base only after reconciliation", async () => {
  const taskEvents = [];
  const metadata = [];
  const publications = [];
  const sessions = new Map([
    ["session-1", { agentRuns: [], sessionId: "session-1", status: "active" }],
    ["session-2", { agentRuns: [], sessionId: "session-2", status: "active" }]
  ]);
  const runtime = {
    async getSession(sessionId) {
      return sessions.get(sessionId);
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async listSessionSummaries() {
      return [...sessions.values()];
    },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask() { return { assistantHelper: { scope: { id: "pending-naming-cleanup" }, conversationId: "retained-native-id" } }; },
      async writeBackgroundTaskEvent(sessionId, taskId, input) {
        assert.equal(sessionId, "session-1");
        assert.equal(taskId, "save-work");
        assert.ok(["running", "ready", "failed"].includes(input.patch.status));
        taskEvents.push(input);
        return {
          ...input.patch,
          events: taskEvents.map((entry) => entry.event),
          id: taskId
        };
      },
      async writeMetadataValue(sessionId, name, value) {
        metadata.push([sessionId, name, value]);
      }
    }
  };
  const service = createService({
    project: {
      async readCurrentProject() { return { slug: "test-project", repository: { mode: "managed_git", defaultBranch: "main" } }; },
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    async publishSessionChanged(...args) {
      publications.push(args);
    },
    terminals: {
      async requireAssistantAccess() {
        return { ok: true };
      },
      async saveSessionWork(sessionId, input) {
        assert.equal(sessionId, "session-1");
        await input.onRepositoryWriteAcquired();
        await input.onProgress({ kind: "canonical-refreshed", message: "Canonical source refreshed." });
        return {
          reconciled: true,
          saveCommit: "def456",
          status: "saved"
        };
      }
    }
  });

  const result = await service.saveSessionWork("session-1", { originId: "tab:test" });
  assert.equal(result.ok, true);
  assert.equal(result.operation.status, "ready");
  assert.deepEqual(metadata, [
    ["session-1", "canonical_commit", "def456"],
    ["session-1", "base_commit", "def456"],
    ["session-2", "canonical_commit", "def456"]
  ]);
  assert.deepEqual(taskEvents.map((entry) => entry.event.kind), [
    "save-started",
    "canonical-refreshed",
    "saved"
  ]);
  assert.equal(taskEvents[0].reset, true);
  assert.equal(taskEvents[0].patch.assistantHelper.conversationId, "retained-native-id");
  assert.equal(taskEvents[1].reset, undefined);
  assert.equal(taskEvents[2].reset, undefined);
  assert.deepEqual(publications.map((entry) => entry[1].reason), [
    "session-save-started",
    "session-save-progress",
    "session-save-completed",
    "repository-canonical-changed"
  ]);
  assert.equal(publications[3][0], "session-2");
  assert.deepEqual(publications[3][1].payload, {
    canonicalCommit: "def456",
    sourceSessionId: "session-1"
  });
});

for (const namingFallback of [false, true]) {
  test(`native Save persists its ${namingFallback ? "successful naming fallback" : "semantic commit-title profile"} across a durable task reload`, async () => {
    await withTemporaryRoot(async (targetRoot) => {
      const sessionId = "save-profile-audit";
      const store = createVibe64SessionStore({
        projectContextRoot: targetRoot,
        projectRuntimeRoot: projectRuntimeRoot(targetRoot)
      });
      await store.createSession({
        runtimeKind: "genesis",
        sessionId
      });
      const executionProfile = {
        limits: {
          maxInputCharacters: 12_000,
          maxOutputCharacters: 1_000,
          timeoutMs: 45_000
        },
        model: "provider-owned-helper-model",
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
        revision: "codex-helper-v2",
        thinking: "low",
        workloadId: "commit_title"
      };
      const runtime = {
        getSession(id) {
          return store.readSession(id);
        },
        getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
        async listSessionSummaries() {
          return [await store.readSession(sessionId)];
        },
        store
      };
      const service = createService({
        project: {
        async readCurrentProject() { return { slug: "test-project", repository: { mode: "managed_git", defaultBranch: "main" } }; },
          async createRuntime() {
            return runtime;
          },
          createRuntimeWithoutSource(options) { return this.createRuntime(options); }
        },
        terminals: {
          async requireAssistantAccess() {
            return { ok: true };
          },
          async saveSessionWork(_sessionId, input) {
            await input.onRepositoryWriteAcquired();
            if (namingFallback) await input.onProgress({
              code: "vibe64_session_save_message_failed",
              kind: "message",
              message: "Assistant naming is unavailable. Saving with a checkpoint-based version name.",
              stage: "message-fallback"
            });
            await input.onProgress({
              executionProfile,
              kind: "message",
              message: "Version name ready.",
              stage: "message-ready"
            });
            return {
              commitTitleExecutionProfile: executionProfile,
              reconciled: true,
              saveCommit: "saved-profile-commit",
              status: "saved"
            };
          }
        }
      });

      const saved = await service.saveSessionWork(sessionId, {});
      assert.equal(saved.ok, true);

      const reloadedStore = createVibe64SessionStore({
        projectContextRoot: targetRoot,
        projectRuntimeRoot: projectRuntimeRoot(targetRoot)
      });
      const reloadedTask = await reloadedStore.readBackgroundTask(sessionId, "save-work");
      assert.equal(reloadedTask.status, "ready");
      assert.equal(reloadedTask.error, "");
      assert.equal(reloadedTask.code || "", "");
      assert.equal(reloadedTask.saveCommit, "saved-profile-commit");
      if (namingFallback) assert.ok(reloadedTask.events.some(event =>
        event.message === "Assistant naming is unavailable. Saving with a checkpoint-based version name."));
      assert.deepEqual(reloadedTask.executionProfile, executionProfile);
      assert.deepEqual(reloadedTask.commitTitleExecutionProfile, executionProfile);
      assert.equal(reloadedTask.commitTitleExecutionProfile.profileId, "helper");
      assert.equal(reloadedTask.commitTitleExecutionProfile.revision, "codex-helper-v2");
      assert.equal(reloadedTask.commitTitleExecutionProfile.workloadId, "commit_title");
    });
  });
}

test("a successful Save keeps mirror maintenance failure as a visible retryable warning", async () => {
  const taskEvents = [];
  const runtime = {
    async getSession() {
      return { agentRuns: [], sessionId: "session-1", status: "active" };
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async listSessionSummaries() {
      return [{ agentRuns: [], sessionId: "session-1", status: "active" }];
    },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask() {
        return null;
      },
      async writeBackgroundTaskEvent(_sessionId, _taskId, input) {
        taskEvents.push(input);
        return {
          ...input.patch,
          events: taskEvents.map((entry) => entry.event),
          id: "save-work"
        };
      },
      async writeMetadataValue() {}
    }
  };
  const cacheMaintenance = {
    attempted: true,
    code: "vibe64_test_cache_refresh_failed",
    kind: "github_mirror",
    message: "Your work was saved, but Vibe64 could not refresh its local clone cache. A later session or Save will retry it.",
    reason: "refresh_failed",
    retryable: true,
    status: "retryable"
  };
  const service = createService({
    project: {
      async readCurrentProject() { return { slug: "test-project", repository: { mode: "managed_git", defaultBranch: "main" } }; },
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    async publishSessionChanged() {},
    terminals: {
      async requireAssistantAccess() {
        return { ok: true };
      },
      async saveSessionWork(_sessionId, input) {
        await input.onRepositoryWriteAcquired();
        await input.onProgress({
          cacheMaintenance,
          kind: "cache-warning",
          message: cacheMaintenance.message,
          stage: "cache-maintenance-warning"
        });
        return {
          cacheMaintenance,
          reconciled: true,
          saveCommit: "saved-with-warning",
          status: "saved"
        };
      }
    }
  });

  const result = await service.saveSessionWork("session-1", {});

  assert.equal(result.ok, true);
  assert.equal(result.operation.status, "ready");
  assert.equal(result.operation.cacheMaintenance.status, "retryable");
  assert.equal(result.operation.cacheMaintenance.retryable, true);
  assert.deepEqual(taskEvents.map((entry) => entry.event.kind), [
    "save-started",
    "cache-warning",
    "saved"
  ]);
  assert.match(taskEvents.at(-1).event.message, /local clone cache could not be refreshed/u);
  assert.equal(Object.hasOwn(result.operation, "error"), false);
});

test("a Save while the main chat's AI works tells it what was saved and which files Save changed, and nothing when the session stays behind", async () => {
  const taskEvents = [];
  const notes = [];
  const results = [
    { reconciled: true, refreshedPaths: [".genesis/machine-city.json"], saveCommit: "saved-mid-turn", status: "saved", unsavedPathCount: 2 },
    { reconciled: false, saveCommit: "saved-again", status: "published_needs_reconcile" }
  ];
  const runtime = {
    async getSession() {
      return { agentRuns: [], sessionId: "session-1", status: "active" };
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async listSessionSummaries() {
      return [{ agentRuns: [], sessionId: "session-1", status: "active" }];
    },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask() { return null; },
      async writeBackgroundTaskEvent(_sessionId, _taskId, input) {
        taskEvents.push(input);
        return { ...input.patch, events: taskEvents.map((entry) => entry.event), id: "save-work" };
      },
      async writeMetadataValue() {}
    }
  };
  const service = createService({
    project: {
      async readCurrentProject() { return { slug: "test-project", repository: { mode: "managed_git", defaultBranch: "main" } }; },
      async createRuntime() { return runtime; },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    async publishSessionChanged() {},
    terminals: {
      async noteMainChat(sessionId, note) {
        notes.push({ note, sessionId });
        return { delivered: true };
      },
      async requireAssistantAccess() { return { ok: true }; },
      async saveSessionWork(_sessionId, input) {
        await input.onRepositoryWriteAcquired();
        return results.shift();
      }
    }
  });

  const result = await service.saveSessionWork("session-1", {});

  assert.equal(result.ok, true);
  assert.equal(taskEvents.at(-1).event.message, "Session work was saved.\n2 files changed while Save ran; those changes stay unsaved.");
  assert.deepEqual(notes, [{
    note: {
      message: "Vibe64 saved this session's work as it was when Save started, including unfinished changes. Changes made to files after that are not saved yet. Save also regenerated these files: .genesis/machine-city.json. Re-read them before editing them."
    },
    sessionId: "session-1"
  }]);
  assert.equal((await service.saveSessionWork("session-1", {})).ok, true);
  assert.equal(notes.length, 1, "a session left on its earlier version is told nothing");
});

test("a reconciled Save supersedes an older failed session update", async () => {
  const tasks = new Map([
    ["update-session", {
      code: "vibe64_session_update_conflict",
      error: "Conflict",
      events: [],
      id: "update-session",
      status: "failed"
    }]
  ]);
  const runtime = {
    async getSession() {
      return { agentRuns: [], sessionId: "session-1", status: "active" };
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async listSessionSummaries() {
      return [{ agentRuns: [], sessionId: "session-1", status: "active" }];
    },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask(_sessionId, taskId) {
        return tasks.get(taskId) || null;
      },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) {
        const prior = tasks.get(taskId) || { events: [], id: taskId };
        const task = {
          ...prior,
          ...input.patch,
          events: [...(prior.events || []), input.event],
          id: taskId
        };
        tasks.set(taskId, task);
        return task;
      },
      async writeMetadataValue() {}
    }
  };
  const service = createService({
    project: {
      async readCurrentProject() { return { slug: "test-project", repository: { mode: "managed_git", defaultBranch: "main" } }; },
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async requireAssistantAccess() {
        return { ok: true };
      },
      async saveSessionWork(_sessionId, input) {
        await input.onRepositoryWriteAcquired();
        return {
          reconciled: true,
          saveCommit: "saved-commit",
          status: "saved"
        };
      }
    }
  });

  const result = await service.saveSessionWork("session-1", {});

  assert.equal(result.ok, true);
  assert.equal(tasks.get("update-session").status, "ready");
  assert.equal(tasks.get("update-session").code, "");
  assert.equal(tasks.get("update-session").error, "");
  assert.equal(tasks.get("update-session").resolvedBySaveCommit, "saved-commit");
  assert.equal(tasks.get("update-session").events.at(-1).kind, "update-superseded-by-save");
});

test("work inspection repairs a failed update superseded by a later reconciled Save", async () => {
  const tasks = new Map([
    ["save-work", {
      events: [],
      id: "save-work",
      reconciled: true,
      saveCommit: "saved-commit",
      status: "ready",
      updatedAt: "2026-08-19T12:01:00.000Z"
    }],
    ["update-session", {
      code: "vibe64_session_update_conflict",
      error: "Conflict",
      events: [],
      id: "update-session",
      status: "failed",
      updatedAt: "2026-08-19T12:00:00.000Z"
    }]
  ]);
  const runtime = {
    async getSession() {
      return { agentRuns: [], sessionId: "session-1", status: "active" };
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask(_sessionId, taskId) {
        return tasks.get(taskId) || null;
      },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) {
        const prior = tasks.get(taskId) || { events: [], id: taskId };
        const task = {
          ...prior,
          ...input.patch,
          events: [...(prior.events || []), input.event],
          id: taskId
        };
        tasks.set(taskId, task);
        return task;
      }
    }
  };
  const service = createService({
    project: {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async inspectSessionWork() {
        return { unsaved: false };
      }
    }
  });

  const result = await service.inspectSessionWork("session-1", {});

  assert.equal(result.ok, true);
  assert.equal(result.updateOperation.status, "ready");
  assert.equal(result.updateOperation.code, "");
  assert.equal(result.updateOperation.resolvedBySaveCommit, "saved-commit");
});

function failedUpdateInspection(evidence) {
  const conflictMessage = "2 files need review before this session can update: package-lock.json, package.json. Resolve them manually or with AI, then use Review resolved conflicts to apply Update. Fix it with AI can help with the repair.";
  const tasks = new Map([
    ["update-session", {
      checkpointCommit: "c".repeat(40),
      code: "vibe64_session_update_conflict",
      conflictPaths: ["package-lock.json", "package.json"],
      conflictRecovery: { canonicalCommit: "a".repeat(40), conflictPaths: ["package-lock.json", "package.json"], reviewId: "review-1" },
      error: conflictMessage,
      events: [],
      id: "update-session",
      message: conflictMessage,
      operationId: "update-1",
      status: "failed",
      updatedAt: "2026-10-25T14:49:52.000Z"
    }]
  ]);
  const inspected = [];
  const runtime = {
    async getSession() {
      return { agentRuns: [], sessionId: "session-1", status: "active" };
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask(_sessionId, taskId) {
        return tasks.get(taskId) || null;
      },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) {
        const prior = tasks.get(taskId) || { events: [], id: taskId };
        if (typeof input.shouldWrite === "function" && !input.shouldWrite({ previous: prior })) return prior;
        const task = { ...prior, ...input.patch, events: [...(prior.events || []), input.event], id: taskId };
        tasks.set(taskId, task);
        return task;
      }
    }
  };
  const service = createService({
    project: {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async inspectSessionWork() {
        return { unsaved: false, updateAvailable: false };
      },
      async inspectSessionUpdateFailure(sessionId, input) {
        inspected.push({
          sessionId,
          targetCommit: input.targetCommit,
          ...(input.connectedRepository ? { connectedRepository: input.connectedRepository } : {})
        });
        if (evidence instanceof Error) throw evidence;
        return evidence;
      }
    }
  });
  return { conflictMessage, inspected, service, tasks };
}

test("work inspection resolves a failed Update the session repaired outside Save and records why", async () => {
  const repaired = { canonicalCommit: "b".repeat(40), gitOperation: "", sessionHead: "d".repeat(40), unmergedPaths: [] };
  for (const [evidence, reason] of [
    [{ ...repaired, targetInHead: true, updateNeeded: false }, /contains the saved version this Update was trying to apply/u],
    [{ ...repaired, targetInHead: false, updateNeeded: false }, /already contains the latest saved version/u],
    // A newer saved version arrived after the repair: the old failure is over; Update is simply available.
    [{ ...repaired, targetInHead: true, updateNeeded: true }, /contains the saved version this Update was trying to apply/u]
  ]) {
    const { inspected, service, tasks } = failedUpdateInspection(evidence);
    const result = await service.inspectSessionWork("session-1", {});
    assert.equal(result.ok, true);
    assert.deepEqual(inspected, [{ sessionId: "session-1", targetCommit: "a".repeat(40) }]);
    assert.equal(result.updateOperation.status, "ready");
    assert.equal(result.updateOperation.code, "");
    assert.equal(result.updateOperation.error, "");
    assert.equal(result.updateOperation.resolvedAtCommit, "d".repeat(40));
    // The record is kept with its recovery evidence, not deleted.
    assert.equal(result.updateOperation.checkpointCommit, "c".repeat(40));
    assert.equal(result.updateOperation.conflictRecovery.reviewId, "review-1");
    const event = tasks.get("update-session").events.at(-1);
    assert.equal(event.kind, "update-resolved-in-repository");
    assert.match(event.message, reason);
    assert.match(event.message, /no unfinished Git operation or conflicted file/u);
  }
});

test("work inspection reads a connected copy's failed Update in that copy's checkout", async () => {
  const unresolved = { canonicalCommit: "a".repeat(40), gitOperation: "", sessionHead: "d".repeat(40), targetInHead: false,
    unmergedPaths: [], updateNeeded: true };
  const { inspected, service, tasks } = failedUpdateInspection(unresolved);
  tasks.set("update-session", { ...tasks.get("update-session"), connectedRepository: "library" });
  const result = await service.inspectSessionWork("session-1", {});
  assert.deepEqual(inspected, [{ connectedRepository: "library", sessionId: "session-1", targetCommit: "a".repeat(40) }]);
  assert.equal(result.updateOperation.status, "failed");
});

test("an interrupted Save of connected copies alone records no commit of the session's own and lists the copies it saved", async () => {
  const metadata = [];
  const retired = [];
  let saveTask = { id: "save-work", operationId: "save-1", status: "running" };
  const runtime = {
    async getSession() { return { sessionId: "session-1", status: "active" }; },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask(_sessionId, taskId) {
        return taskId === "save-work" ? saveTask : { id: "update-session", status: "ready" };
      },
      async writeBackgroundTaskEvent(_sessionId, _taskId, input) {
        saveTask = { ...saveTask, ...input.patch, events: [input.event] };
        return saveTask;
      },
      async writeMetadataValue(...args) { metadata.push(args); }
    }
  };
  const service = createService({
    project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    terminals: {
      async inspectSessionWork() { return { unsaved: false }; },
      async recoverSessionWorkSave() {
        return { connected: [{ name: "library", saveCommit: "f".repeat(40) }], ok: true, reconciled: true, recovered: true, status: "saved" };
      },
      async retireSessionWorkSave(_sessionId, input) { retired.push(input.operationId); }
    }
  });

  const result = await service.inspectSessionWork("session-1", {});

  assert.equal(result.operation.status, "ready");
  assert.equal(result.operation.events[0].kind, "save-recovered");
  assert.equal(result.operation.events[0].message, `Interrupted Save recovered and reconciled.\n[Connected] library saved at ${"f".repeat(12)}.`);
  assert.deepEqual(metadata, []);
  assert.deepEqual(retired, []);
});

test("a copy's Update conflict fails Update once the session's own update is recorded, and its review resumes from that record", async () => {
  const recovery = {
    baseCommit: "base",
    canonicalCommit: "library-main",
    checkpointTree: "checkpoint",
    conflictPaths: ["../connected/library/library.txt"],
    conflictTree: "conflict-tree",
    connectedRepository: "library",
    oldHead: "head",
    oldIndexTree: "index",
    reviewId: "review-library"
  };
  const message = "1 file in connected repository library needs review before this session can update: ../connected/library/library.txt.";
  const conflicted = {
    code: "vibe64_session_update_conflict",
    conflictPaths: recovery.conflictPaths,
    conflictRecovery: recovery,
    error: message,
    line: `[Connected] library was not updated and is unchanged: ${message}`,
    name: "library",
    status: "failed"
  };
  const tasks = new Map();
  const metadata = [];
  const session = { agentRuns: [], metadata: {}, sessionId: "session-1", status: "active" };
  const runtime = {
    async getSession() { return session; },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async listSessionSummaries() { return [session]; },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask(_sessionId, taskId) { return tasks.get(taskId) || null; },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) {
        const prior = input.reset === true ? { events: [], id: taskId } : tasks.get(taskId) || { events: [], id: taskId };
        const task = { ...prior, ...input.patch, events: [...(prior.events || []), input.event], id: taskId };
        tasks.set(taskId, task);
        return task;
      },
      async writeMetadataValue(_sessionId, name, value) {
        metadata.push([name, value]);
        session.metadata[name] = value;
      }
    }
  };
  const calls = [];
  let preparations = 0;
  const service = createService({
    project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    async publishSessionChanged() {},
    setupRunner: {
      async start() {
        preparations += 1;
        session.workspaceSetup = { status: "ready" };
        return { state: session.workspaceSetup, completion: Promise.resolve(session.workspaceSetup) };
      }
    },
    terminals: {
      async inspectSessionWork() { return { ahead: 0, behind: 0, canonicalCommit: "canonical", sessionHead: "canonical", updateAvailable: false }; },
      async updateSessionWork(_sessionId, input) {
        calls.push(input);
        await input.onRepositoryWriteAcquired();
        const connected = calls.length === 1 ? [conflicted] : [{ line: "[Connected] library updated to library-main.", name: "library", status: "updated" }];
        return { canonicalCommit: "canonical", connected, reconciled: true, status: "updated" };
      }
    }
  });

  const failed = await service.updateSessionWork("session-1", {});

  assert.equal(failed.ok, false);
  assert.equal(failed.code, "vibe64_session_update_conflict");
  assert.equal(failed.error, message);
  assert.deepEqual(failed.details.conflictRecovery, recovery);
  assert.equal(failed.details.connectedRepository, "library");
  // The session's own repository was updated and stays recorded.
  assert.deepEqual(metadata.filter(([name]) => name.endsWith("_commit")), [["canonical_commit", "canonical"], ["base_commit", "canonical"]]);
  assert.equal(preparations, 1);
  const record = tasks.get("update-session");
  assert.equal(record.status, "failed");
  assert.equal(record.connectedRepository, "library");
  assert.deepEqual(record.conflictRecovery, recovery);
  assert.deepEqual(record.conflictPaths, recovery.conflictPaths);

  const retried = await service.updateSessionWork("session-1", { reviewedConflictId: "review-library" });

  assert.deepEqual(calls[1].conflictRecovery, recovery);
  assert.equal(calls[1].reviewedConflictId, "review-library");
  assert.equal(retried.ok, true);
  assert.equal(tasks.get("update-session").status, "ready");
  assert.equal(tasks.get("update-session").conflictRecovery, null);
  assert.equal(tasks.get("update-session").events.at(-1).message, "This session was updated.\n[Connected] library updated to library-main.");
});

test("work inspection keeps a failed Update, with its reason, while the conflict is unresolved", async () => {
  const unresolved = { canonicalCommit: "a".repeat(40), gitOperation: "", sessionHead: "d".repeat(40), unmergedPaths: [] };
  for (const evidence of [
    { ...unresolved, targetInHead: false, updateNeeded: true },
    // The session's own rebase stopped on the conflict; HEAD already sits on the target.
    { ...unresolved, gitOperation: "rebase", targetInHead: true, unmergedPaths: ["package.json"], updateNeeded: false },
    { ...unresolved, targetInHead: true, unmergedPaths: ["package.json"], updateNeeded: false },
    { ...unresolved, gitOperation: "merge", targetInHead: true, updateNeeded: false },
    {},
    Object.assign(new Error("git is unavailable"), { code: "git_failed" })
  ]) {
    const { conflictMessage, service, tasks } = failedUpdateInspection(evidence);
    const result = await service.inspectSessionWork("session-1", {});
    assert.equal(result.ok, true);
    assert.equal(result.updateOperation.status, "failed");
    assert.equal(result.updateOperation.code, "vibe64_session_update_conflict");
    assert.equal(result.updateOperation.error, conflictMessage);
    assert.deepEqual(tasks.get("update-session").events, []);
  }
});

test("Update starts fresh and automatically prepares the updated workspace", async () => {
  const conflictRecovery = {
    baseCommit: "base",
    canonicalCommit: "canonical",
    checkpointTree: "checkpoint",
    conflictPaths: ["shared.txt"],
    conflictTree: "conflict-tree",
    reviewId: "review-id",
    oldHead: "head",
    oldIndexTree: "index"
  };
  const tasks = new Map();
  const taskWrites = [];
  const metadata = [];
  const session = {
    agentRuns: [],
    metadata: {},
    sessionId: "session-1",
    status: "active"
  };
  const runtime = {
    async getSession() {
      return session;
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async listSessionSummaries() {
      return [session];
    },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask(_sessionId, taskId) {
        return tasks.get(taskId) || null;
      },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) {
        taskWrites.push({ input, taskId });
        const prior = input.reset === true
          ? { events: [], id: taskId }
          : tasks.get(taskId) || { events: [], id: taskId };
        const task = {
          ...prior,
          ...input.patch,
          events: [...(prior.events || []), input.event],
          id: taskId
        };
        tasks.set(taskId, task);
        return task;
      },
      async writeMetadataValue(_sessionId, name, value) {
        metadata.push([name, value]);
        session.metadata[name] = value;
      }
    }
  };
  let updates = 0;
  let denyWrite = false;
  let rejectPreparation = false;
  const preparations = [];
  const publications = [];
  const notes = [];
  const changedPaths = Array.from({ length: 25 }, (_entry, index) => `src/file-${String(index).padStart(2, "0")}.js`);
  const service = createService({
    project: {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    async publishSessionChanged(_sessionId, event) {
      publications.push(event);
    },
    setupRunner: {
      async start(input) {
        assert.equal(input.runtime, runtime);
        assert.equal(input.session.metadata.base_commit, "canonical");
        assert.equal(tasks.get("update-session").status, "running");
        assert.notEqual(input.retry, true);
        if (rejectPreparation) throw new Error("Preparation could not start.");
        const pending = Promise.withResolvers();
        preparations.push(pending);
        session.workspaceSetup = { status: "running" };
        return { state: session.workspaceSetup, completion: pending.promise };
      }
    },
    terminals: {
      async inspectSessionWork() {
        return {
          ahead: 0,
          behind: 0,
          canonicalCommit: "canonical",
          sessionHead: "canonical",
          updateAvailable: false
        };
      },
      async updateSessionWork(_sessionId, input) {
        if (denyWrite) {
          const error = new Error("Another repository write is active.");
          error.code = "vibe64_agent_write_mode_busy";
          throw error;
        }
        updates += 1;
        await input.onRepositoryWriteAcquired();
        if (updates === 1) {
          assert.equal(input.conflictRecovery, null);
          const error = new Error("One file needs review.");
          error.code = "vibe64_session_update_conflict";
          error.details = {
            conflictPaths: ["shared.txt"],
            conflictRecovery
          };
          throw error;
        }
        assert.deepEqual(input.conflictRecovery, updates === 2 ? conflictRecovery : null);
        assert.equal(input.reviewedConflictId, updates === 2 ? conflictRecovery.reviewId : "");
        const running = tasks.get("update-session");
        assert.equal(running.status, "running");
        assert.equal(running.error, undefined);
        assert.equal(running.conflictRecovery, undefined);
        assert.equal(running.mergedCommit, undefined);
        assert.deepEqual(running.events.map((event) => event.kind), ["update-started"]);
        return {
          canonicalCommit: "canonical",
          connected: [{
            canonicalCommit: "library", line: "[Connected] library updated.", name: "library", status: "updated",
            updatedPathCount: 1, updatedPaths: ["../connected/library/index.js"]
          }],
          reconciled: true,
          status: "updated",
          updatedPathCount: 30,
          updatedPaths: changedPaths
        };
      },
      async noteMainChat(sessionId, note) {
        notes.push({ sessionId, note });
        return { delivered: false, waiting: true };
      }
    }
  });

  const failed = await service.updateSessionWork("session-1", {});
  assert.equal(failed.ok, false);
  assert.equal(tasks.get("update-session").status, "failed");
  assert.deepEqual(tasks.get("update-session").conflictRecovery, conflictRecovery);
  assert.equal(preparations.length, 0, "A conflicting update must not start preparation.");

  const retried = await service.updateSessionWork("session-1", {
    reviewedConflictId: conflictRecovery.reviewId
  });
  assert.equal(retried.ok, true);
  assert.equal(retried.operation.status, "ready");
  assert.equal(retried.operation.conflictRecovery, null);
  assert.deepEqual(retried.operation.conflictPaths, []);
  assert.equal(retried.operation.code, "");
  assert.equal(retried.operation.error, "");
  assert.equal(notes.length, 1, "Only a successful Update tells the main chat");
  assert.deepEqual(notes[0], {
    sessionId: "session-1",
    note: {
      message: `Vibe64 updated this session to the saved version. These files changed: ${changedPaths.slice(0, 20).join(", ")} and 11 more. Re-read them before editing them, and re-run any checks that touch them.`,
      nextTurn: true
    }
  });
  assert.equal(preparations.length, 1, "The HTTP result must not wait for preparation to finish.");
  assert.equal(publications.at(-1).session.workspaceSetup.status, "running");
  assert.deepEqual(
    taskWrites.filter(({ input }) => input.event.kind === "update-started")
      .map(({ input }) => input.reset),
    [true, true]
  );
  assert.deepEqual(
    retried.operation.events.map((event) => event.kind),
    ["update-started", "updated"]
  );
  assert.ok(metadata.some(([name, value]) => name === "base_commit" && value === "canonical"));

  for (const status of ["failed", "running"]) {
    const previous = {
      status,
      operationId: "abandoned-attempt",
      error: "The conflicting file has not changed since the failed update.",
      conflictRecovery,
      mergedCommit: "old-prepared-commit",
      events: [{ kind: "old-failure" }]
    };
    tasks.set("update-session", previous);
    denyWrite = true;
    const denied = await service.updateSessionWork("session-1", {});
    assert.equal(denied.code, "vibe64_agent_write_mode_busy");
    assert.equal(tasks.get("update-session"), previous);

    denyWrite = false;
    const fresh = await service.updateSessionWork("session-1", {});
    assert.equal(fresh.ok, true);
    assert.notEqual(fresh.operation.operationId, previous.operationId);
    assert.equal(fresh.operation.status, "ready");
    assert.equal(fresh.operation.conflictRecovery, null);
    assert.deepEqual(fresh.operation.events.map((event) => event.kind), ["update-started", "updated"]);
  }
  assert.equal(preparations.length, 3);
  rejectPreparation = true;
  const preparedFailed = await service.updateSessionWork("session-1", {});
  assert.equal(preparedFailed.ok, true, "A preparation startup failure must not undo successful Update.");
  assert.equal(preparedFailed.operation.status, "ready");
  session.workspaceSetup = { status: "failed", diagnostic: "Dependency installation failed." };
  for (const pending of preparations) pending.resolve(session.workspaceSetup);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(tasks.get("update-session").status, "ready");
  assert.ok(publications.some((event) => event.reason === "workspace-setup-completed" &&
    event.workspaceSetup.status === "failed"));
});

test("a cancelled Update keeps the conflicts it was resuming, and a Cancel before it starts leaves its record alone", async () => {
  const conflictRecovery = { canonicalCommit: "canonical", conflictPaths: ["shared.txt"], reviewId: "review-id" };
  const conflicted = { status: "failed", code: "vibe64_session_update_conflict", conflictPaths: ["shared.txt"], conflictRecovery,
    error: "One file needs review.", events: [{ kind: "update-failed" }] };
  const tasks = new Map([["update-session", conflicted]]);
  const session = { agentRuns: [], metadata: {}, sessionId: "session-1", status: "active" };
  const runtime = {
    async getSession() { return session; },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask(_sessionId, taskId) { return tasks.get(taskId) || null; },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) {
        const prior = input.reset === true ? { events: [], id: taskId } : tasks.get(taskId) || { events: [], id: taskId };
        const task = { ...prior, ...input.patch, events: [...(prior.events || []), input.event], id: taskId };
        tasks.set(taskId, task);
        return task;
      }
    }
  };
  const cancelledError = () => Object.assign(new Error("Update was cancelled before it changed this session."), {
    code: "vibe64_session_update_cancelled"
  });
  const signals = [];
  let cancel = null;
  const service = createService({
    project: {
      async createRuntime() { return runtime; },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    async publishSessionChanged() {},
    setupRunner: { async start() { assert.fail("A cancelled Update prepares nothing."); } },
    terminals: {
      // As terminals does: a Cancel while waiting for the session ends Update before it records a start.
      async updateSessionWork(_sessionId, input) {
        signals.push(input.signal);
        if (input.signal.aborted) throw cancelledError();
        await input.onRepositoryWriteAcquired();
        // Cancel lands while Update runs: terminals stops it and answers so.
        cancel.abort();
        throw cancelledError();
      }
    }
  });
  const run = (input) => {
    cancel = new AbortController();
    return service.updateSessionWork("session-1", { ...input, signal: cancel.signal });
  };

  const answer = await run({ reviewedConflictId: "review-id" });
  assert.equal(signals[0], cancel.signal, "Update is handed the Cancel's stop");
  assert.equal(answer.ok, false);
  assert.equal(answer.code, "vibe64_session_update_cancelled");
  const record = tasks.get("update-session");
  assert.equal(record.status, "failed");
  assert.equal(record.code, "vibe64_session_update_cancelled");
  assert.equal(record.error, "Update was cancelled before it changed this session.");
  assert.deepEqual(record.conflictRecovery, conflictRecovery, "Fix with AI and the next Update resume the same conflicts");
  assert.deepEqual(record.conflictPaths, ["shared.txt"]);
  assert.deepEqual(record.events.map((event) => event.kind), ["update-started", "update-cancelled"]);

  const plain = await run({});
  assert.equal(plain.code, "vibe64_session_update_cancelled");
  assert.equal(tasks.get("update-session").conflictRecovery, null, "an ordinary Update starts over, cancelled or not");

  tasks.set("update-session", conflicted);
  const early = new AbortController();
  early.abort();
  const before = await service.updateSessionWork("session-1", { reviewedConflictId: "review-id", signal: early.signal });
  assert.equal(before.code, "vibe64_session_update_cancelled");
  assert.equal(tasks.get("update-session"), conflicted);
});

for (const { code, details, kept } of [
  { code: "vibe64_session_update_worktree_changed", details: { undone: true }, kept: true },
  { code: "vibe64_session_update_ignored_file", details: {}, kept: true },
  { code: "vibe64_session_update_worktree_changed", details: { undone: false }, kept: false },
  { code: "vibe64_session_update_head_moved", details: {}, kept: false }
]) {
  const stop = `${code}${details.undone === false ? ", staying updated," : ""}`;
  test(`an Update that stops with ${stop} ${kept ? "keeps the conflicts it was resuming" : "has no conflicts left to resume"}`, async () => {
    const conflictRecovery = { canonicalCommit: "canonical", conflictPaths: ["shared.txt"], reviewId: "review-id" };
    const tasks = new Map([["update-session", { status: "failed", code: "vibe64_session_update_conflict",
      conflictPaths: ["shared.txt"], conflictRecovery, error: "One file needs review.", events: [] }]]);
    const session = { agentRuns: [], metadata: {}, sessionId: "session-1", status: "active" };
    const runtime = {
      async getSession() { return session; },
      getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
      store: {
        async listSessionConversations() { return []; },
        async readBackgroundTask(_sessionId, taskId) { return tasks.get(taskId) || null; },
        async writeBackgroundTaskEvent(_sessionId, taskId, input) {
          const prior = input.reset === true ? { events: [], id: taskId } : tasks.get(taskId) || { events: [], id: taskId };
          const task = { ...prior, ...input.patch, events: [...(prior.events || []), input.event], id: taskId };
          tasks.set(taskId, task);
          return task;
        }
      }
    };
    const service = createService({
      project: {
        async createRuntime() { return runtime; },
        createRuntimeWithoutSource(options) { return this.createRuntime(options); }
      },
      async publishSessionChanged() {},
      setupRunner: { async start() { assert.fail("A stopped Update prepares nothing."); } },
      terminals: {
        async updateSessionWork(_sessionId, input) {
          await input.onRepositoryWriteAcquired();
          throw Object.assign(new Error("Update stopped."), { code, details });
        }
      }
    });
    const answer = await service.updateSessionWork("session-1", { reviewedConflictId: "review-id" });
    assert.equal(answer.code, code);
    const record = tasks.get("update-session");
    assert.equal(record.code, code);
    if (kept) {
      assert.deepEqual(record.conflictRecovery, conflictRecovery, "the next repair check resumes the same conflicts");
      assert.deepEqual(record.conflictPaths, ["shared.txt"]);
    } else {
      assert.equal(record.conflictRecovery, null, "the session no longer has the conflicts it was resuming");
      assert.deepEqual(record.conflictPaths, []);
    }
  });
}

test("one exact update check is shared, cached, and invalidates every sibling session", async () => {
  const metadata = [];
  const publications = [];
  const sessions = new Map([
    ["session-1", {
      agentRuns: [],
      metadata: { base_commit: "canonical-old" },
      sessionId: "session-1",
      status: "active"
    }],
    ["session-2", {
      agentRuns: [],
      metadata: { base_commit: "canonical-old" },
      sessionId: "session-2",
      status: "active"
    }]
  ]);
  const runtime = {
    async getSession(sessionId) {
      return sessions.get(sessionId);
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async listSessionSummaries() {
      return [...sessions.values()];
    },
    store: {
      async writeMetadataValue(sessionId, name, value) {
        metadata.push([sessionId, name, value]);
        const session = sessions.get(sessionId);
        session.metadata = {
          ...session.metadata,
          [name]: value
        };
      }
    }
  };
  let exactChecks = 0;
  let finishExactCheck;
  const exactCheck = new Promise((resolve) => {
    finishExactCheck = resolve;
  });
  const service = createService({
    project: {
      async readCurrentProject() { return { slug: "test-project", repository: { mode: "managed_git", defaultBranch: "main" } }; },
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    async publishSessionChanged(...args) {
      publications.push(args);
    },
    terminals: {
      async checkSessionUpdates() {
        exactChecks += 1;
        return exactCheck;
      }
    }
  });

  const firstCheck = service.checkSessionUpdates("session-1", {});
  const joinedCheck = service.checkSessionUpdates("session-1", { force: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(exactChecks, 1);
  finishExactCheck({
    ahead: 0,
    behind: 2,
    canonicalCommit: "canonical-new",
    incomingVersions: [
      {
        author: "Kim",
        committedAt: "2026-08-19T07:14:00.000Z",
        commit: "a".repeat(40),
        message: "Newest saved work"
      },
      {
        author: "Geoff",
        committedAt: "2026-08-19T07:13:00.000Z",
        commit: "b".repeat(40),
        isMerge: true,
        message: "Earlier saved work"
      }
    ],
    incomingVersionsTruncated: false,
    reconciled: false,
    sessionHead: "session-old",
    updateAvailable: true
  });
  const [result, joined] = await Promise.all([firstCheck, joinedCheck]);
  const cached = await service.checkSessionUpdates("session-1", {});
  assert.equal(result.updateAvailable, true);
  assert.equal(result.relationship, "behind");
  assert.equal(result.updateStrategy, "rebase");
  assert.equal(joined.checkedAt, result.checkedAt);
  assert.equal(joined.canonicalCommit, result.canonicalCommit);
  assert.equal(cached.cached, true);
  assert.equal(exactChecks, 1);
  assert.match(result.checkedAt, /^\d{4}-\d{2}-\d{2}T/u);
  assert.equal(metadata[0][0], "session-1");
  assert.equal(metadata[0][1], "canonical_commit");
  assert.equal(metadata[0][2], "canonical-new");
  assert.equal(metadata[1][0], "session-1");
  assert.equal(metadata[1][1], "repository_update_check");
  assert.deepEqual(JSON.parse(metadata[1][2]), {
    ahead: 0,
    behind: 2,
    canonicalCommit: "canonical-new",
    checkedAt: result.checkedAt,
    incomingVersions: [
      {
        author: "Kim",
        committedAt: "2026-08-19T07:14:00.000Z",
        commit: "a".repeat(40),
        isMerge: false,
        message: "Newest saved work",
        shortCommit: "aaaaaaaa"
      },
      {
        author: "Geoff",
        committedAt: "2026-08-19T07:13:00.000Z",
        commit: "b".repeat(40),
        isMerge: true,
        message: "Earlier saved work",
        shortCommit: "bbbbbbbb"
      }
    ],
    incomingVersionsTruncated: false,
    relationship: "behind",
    sessionHead: "session-old",
    updateAvailable: true,
    updateStrategy: "rebase"
  });
  assert.deepEqual(metadata[2], ["session-2", "canonical_commit", "canonical-new"]);
  assert.deepEqual(publications.map((entry) => [entry[0], entry[1].reason]), [
    ["session-1", "session-repository-checked"],
    ["session-2", "repository-canonical-changed"]
  ]);
  assert.deepEqual(publications[0][1].payload.repositoryUpdateCheck, JSON.parse(metadata[1][2]));
});

test("an update check asks the session's viewers to read it again only when it moved the session's base", async () => {
  const session = { agentRuns: [], metadata: { base_commit: "canonical-old" }, sessionId: "session-1", status: "active" };
  const publications = [];
  const runtime = {
    async getSessionWithoutSource() { return structuredClone(session); },
    async getSessionChange() { return structuredClone(session); },
    async listSessionSummaries() { return [structuredClone(session)]; },
    store: { async writeMetadataValue(_sessionId, name, value) { session.metadata = { ...session.metadata, [name]: value }; } }
  };
  const service = createService({
    project: {
      async readCurrentProject() { return { slug: "test-project", repository: { mode: "managed_git", defaultBranch: "main" } }; },
      async createRuntimeWithoutSource() { return runtime; }
    },
    async publishSessionChanged(_sessionId, event) { publications.push(event); },
    terminals: {
      // The session holds the newest saved version, so each check finds its work saved there.
      async checkSessionUpdates() {
        return { ahead: 0, behind: 0, canonicalCommit: "canonical-new", incomingVersions: [], reconciled: true,
          sessionHead: "canonical-new", updateAvailable: false };
      }
    }
  });
  await service.checkSessionUpdates("session-1", { force: true });
  await service.checkSessionUpdates("session-1", { force: true });
  assert.equal(session.metadata.base_commit, "canonical-new");
  assert.deepEqual(publications.filter((event) => event.reason === "session-repository-checked")
    .map((event) => event.payload.clientRefresh), [{ includeDetail: true }, undefined]);
});

test("repository history facades read project history without a session and otherwise require a stored session from the selected project", async (t) => {
  await withTemporaryRoot(async (targetRoot) => {
    const selectedRoot = `${targetRoot}/alpha`;
    const foreignRoot = `${targetRoot}/beta`;
    const selectedStore = createVibe64SessionStore({
      projectContextRoot: selectedRoot,
      projectRuntimeRoot: projectRuntimeRoot(selectedRoot)
    });
    const foreignStore = createVibe64SessionStore({
      projectContextRoot: foreignRoot,
      projectRuntimeRoot: projectRuntimeRoot(foreignRoot)
    });
    await selectedStore.createSession({ runtimeKind: "genesis", sessionId: "history-alpha" });
    await foreignStore.createSession({ runtimeKind: "genesis", sessionId: "history-beta" });
    assert.equal((await foreignStore.readSession("history-beta")).projectContextRoot, foreignRoot);

    const commit = "a".repeat(40);
    for (const [operation, input] of [
      ["inspectRepositoryHistory", { cursor: "", limit: "1" }],
      ["inspectRepositoryVersionFiles", { commit, historySnapshotCommit: commit, limit: "1", offset: "0" }],
      ["inspectRepositoryVersionFileDiff", { commit, historySnapshotCommit: commit, lineLimit: "10", path: "first.txt" }]
    ]) {
      await t.test(operation, async () => {
        const calls = [];
        const loaded = [];
        const service = createService({
          project: {
            async createRuntimeWithoutSource() {
              calls.push(["runtimeWithoutSource"]);
              return {
                async getSessionWithoutSource(sessionId) {
                  calls.push(["sessionWithoutSource", sessionId]);
                  const session = await selectedStore.readSession(sessionId);
                  loaded.push(session);
                  return session;
                }
              };
            }
          },
          terminals: {
            async [operation](terminalInput) {
              calls.push(["terminal", terminalInput]);
              return { ok: true };
            }
          }
        });

        const projectHistory = await service[operation](input);
        assert.equal(projectHistory.ok, true);
        assert.deepEqual(calls, [["terminal", { ...input, session: null }]]);
        assert.equal(projectHistory.updateCheck, undefined);

        calls.length = 0;

        const foreign = await service[operation]({ ...input, sessionId: "history-beta" });
        assert.equal(foreign.ok, false);
        assert.equal(foreign.code, "vibe64_session_not_found");
        assert.deepEqual(calls, [
          ["runtimeWithoutSource"],
          ["sessionWithoutSource", "history-beta"]
        ]);
        assert.deepEqual(loaded, []);

        calls.length = 0;
        const selectedInput = { ...input, sessionId: "history-alpha" };
        const selected = await service[operation](selectedInput);
        assert.equal(selected.ok, true);
        assert.equal(loaded.length, 1);
        assert.equal(loaded[0].projectContextRoot, selectedRoot);
        assert.deepEqual(calls, [
          ["runtimeWithoutSource"],
          ["sessionWithoutSource", "history-alpha"],
          ["terminal", { ...selectedInput, session: loaded[0] }]
        ]);
        assert.equal(calls[2][1].session, loaded[0]);
      });
    }
  });
});

test("repository history returns the last successful update check from session state", async () => {
  const checkedAt = "2026-08-19T07:15:00.000Z";
  const service = createService({
    project: {
      async createRuntime() {
        return {
          async getSession() {
            return {
              metadata: {
                canonical_commit: "canonical-new",
                repository_update_check: JSON.stringify({
                  ahead: 3,
                  behind: 2,
                  canonicalCommit: "canonical-new",
                  checkedAt,
                  incomingVersions: [
                    {
                      author: "Kim",
                      committedAt: "2026-08-19T07:14:00.000Z",
                      commit: "c".repeat(40),
                      isMerge: false,
                      message: "Latest saved work"
                    },
                    {
                      author: "Geoff",
                      committedAt: "2026-08-19T07:13:00.000Z",
                      commit: "b".repeat(40),
                      isMerge: true,
                      message: "Earlier saved work"
                    }
                  ],
                  relationship: "diverged",
                  sessionHead: "session-local"
                })
              },
              sessionId: "session-1"
            };
          },
          getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async inspectRepositoryHistory() {
        return {
          historySnapshotCommit: "canonical-new",
          versions: []
        };
      }
    }
  });

  const result = await service.inspectRepositoryHistory({ sessionId: "session-1" });
  assert.deepEqual(result.updateCheck, {
    ahead: 3,
    behind: 2,
    canonicalCommit: "canonical-new",
    checkedAt,
    incomingVersions: [
      {
        author: "Kim",
        committedAt: "2026-08-19T07:14:00.000Z",
        commit: "c".repeat(40),
        isMerge: false,
        message: "Latest saved work",
        shortCommit: "cccccccc"
      },
      {
        author: "Geoff",
        committedAt: "2026-08-19T07:13:00.000Z",
        commit: "b".repeat(40),
        isMerge: true,
        message: "Earlier saved work",
        shortCommit: "bbbbbbbb"
      }
    ],
    incomingVersionsTruncated: false,
    relationship: "diverged",
    sessionHead: "session-local",
    updateAvailable: true,
    updateStrategy: "rebase"
  });
});

test("repository history does not reuse an update check from an older canonical version", async () => {
  const service = createService({
    project: {
      async createRuntime() {
        return {
          async getSession() {
            return {
              metadata: {
                canonical_commit: "canonical-new",
                repository_update_check: JSON.stringify({
                  ahead: 0,
                  behind: 1,
                  canonicalCommit: "canonical-old",
                  checkedAt: "2026-08-19T07:15:00.000Z",
                  relationship: "behind"
                })
              },
              sessionId: "session-1"
            };
          },
          getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async inspectRepositoryHistory() {
        return { versions: [] };
      }
    }
  });

  const result = await service.inspectRepositoryHistory({ sessionId: "session-1" });
  assert.equal(Object.hasOwn(result, "updateCheck"), false);
});

test("repository history does not reuse an old behind check without incoming version facts", async () => {
  const service = createService({
    project: {
      async createRuntime() {
        return {
          async getSession() {
            return {
              metadata: {
                canonical_commit: "canonical-new",
                repository_update_check: JSON.stringify({
                  ahead: 0,
                  behind: 1,
                  canonicalCommit: "canonical-new",
                  checkedAt: "2026-08-19T07:15:00.000Z",
                  relationship: "behind"
                })
              },
              sessionId: "session-1"
            };
          },
          getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async inspectRepositoryHistory() {
        return { versions: [] };
      }
    }
  });

  const result = await service.inspectRepositoryHistory({ sessionId: "session-1" });
  assert.equal(Object.hasOwn(result, "updateCheck"), false);
});

test("native Save returns the repository owner's refusal before touching Git", async () => {
  let saveCalls = 0;
  const service = createService({
    project: {
      async createRuntime() {
        return {
          async getSession() {
            return {
              agentRuns: [{ active: false, state: "finalizing" }],
              sessionId: "session-1",
              status: "active"
            };
          },
          getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
          store: { async listSessionConversations() { return []; }, async readBackgroundTask() { return null; } }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async requireAssistantAccess() {
        return { ok: true };
      },
      async saveSessionWork() {
        saveCalls += 1;
        const error = new Error("Another change to this session is running. Try again when it finishes.");
        error.code = "vibe64_agent_write_mode_busy";
        error.retryable = true;
        throw error;
      }
    }
  });

  const result = await service.saveSessionWork("session-1", {});
  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_agent_write_mode_busy");
  assert.equal(saveCalls, 1);
});

test("an early assistant message waits for workspace preparation and is sent once", async () => {
  let finishSetup;
  const setupFinished = new Promise((resolve) => {
    finishSetup = resolve;
  });
  let sendCount = 0;
  const service = createService({
    project: {
      async createRuntime() {
        return {
          async getSession() {
            return {
              sessionId: "session-1",
              status: "active"
            };
          },
          getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async sendAgentMessage() {
        sendCount += 1;
        return { ok: true };
      }
    },
    setupRunner: {
      isRunning: () => true,
      start: () => null,
      wait: () => setupFinished
    }
  });

  const sending = service.sendAgentMessage("session-1", {
    message: "Build the catalogue."
  });
  // Every double answers at once, so a send that did not wait would have reached terminals within these turns.
  for (let turn = 0; turn < 20; turn += 1) await new Promise(resolve => setImmediate(resolve));
  assert.equal(sendCount, 0, "the message waited for workspace preparation");
  finishSetup({ status: "failed" });
  const result = await sending;
  assert.equal(result.ok, true);
  assert.equal(sendCount, 1);
});

test("live workspace preparation prevents retry and archive races", async () => {
  const service = createService({
    project: {
      async createRuntime() {
        return {
          async getSession() {
            return {
              sessionId: "session-1",
              status: "active"
            };
          },
          getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async requireAssistantSelectionAccess() {
        return { ok: true };
      }
    },
    setupRunner: {
      isRunning: () => true,
      start() {
        const error = new Error("Workspace preparation is already running.");
        error.code = "vibe64_workspace_setup_running";
        throw error;
      },
      wait: () => null
    }
  });

  const archived = await service.archiveSession("session-1", {});
  assert.equal(archived.ok, false);
  assert.equal(archived.code, "vibe64_workspace_setup_running");

  const retried = await service.retryWorkspaceSetup("session-1", {});
  assert.equal(retried.ok, false);
  assert.equal(retried.code, "vibe64_workspace_setup_running");
  assert.equal(retried.messageCode, "vibe64_workspace_setup_already_running");
});

test("archiving retains main and temporary routing cleanup records", async () => {
  for (const temporary of [false, true]) {
    const lock = agentWriteLockHarness();
    // Every store write that could change a routing record, the session's or a chat's.
    const writes = [];
    const recordWrite = (method) => async (sessionId, ...args) => { writes.push({ method, sessionId, args }); };
    lock.store.writeMetadataValue = recordWrite("writeMetadataValue");
    lock.store.mutateSession = recordWrite("mutateSession");
    lock.store.deleteSessionConversation = recordWrite("deleteSessionConversation");
    const record = JSON.stringify({ status: "cancelled", helper: { conversationId: "helper" } });
    const metadata = { assistant_routing_request: record };
    const session = { sessionId: "session-1", sourceReady: true, status: "active", metadata: temporary ? {} : metadata };
    if (temporary) lock.store.listSessionConversations = async () => [{ conversationId: "chat", routingMetadata: metadata }];
    let closed = false;
    const service = createService({ project: { createRuntime: async () => ({ store: lock.store,
      getSession: async () => session,
      getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }, markSessionClosing: async () => { closed = true; } }), createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
      terminals: {},
      setupRunner: { isRunning: () => false, wait: () => null } });
    const result = await service.archiveSession("session-1", {});
    assert.equal(result.ok, false);
    assert.equal(result.code, "vibe64_assistant_routing_pending");
    assert.equal(closed, false);
    // The refusal is saved as the failed archive; the routing record, and its helper to clean up, stay as they were.
    assert.deepEqual(writes.map(({ method, args }) => [method, args[0]]), [["writeMetadataValue", "session_archive_operation"]],
      JSON.stringify(writes));
    assert.equal(JSON.parse(writes[0].args[1]).code, "vibe64_assistant_routing_pending");
    // The saved reason names the one control the stopped-archive notice offers, Retry archive.
    assert.match(JSON.parse(writes[0].args[1]).error, /Retry archive after reconnecting the workspace\./u);
    assert.doesNotMatch(result.error, /Retry Close/u);
  }
});

test("archive cancels exact pending routing outside its lock and retains delivery evidence", async () => {
  for (const temporary of [false, true]) for (const delivery of ["pending", "sending", "uncertain"]) {
    const lock = agentWriteLockHarness();
    // In flight (pending, sending) its turn works; unconfirmed, it may have ended (a request never waits, 10 Dec 2026).
    const route = { messageId: "original", delivery, status: delivery === "uncertain" ? "complete" : "working", input: { message: "Keep my history" },
      attemptedMessageId: delivery === "pending" ? "" : "native-attempt" };
    const metadata = { assistant_routing_request: JSON.stringify(route) };
    const session = { sessionId: "session-1", status: "active", sourceReady: true, metadata: temporary ? {} : metadata };
    const calls = [];
    if (temporary) lock.store.listSessionConversations = async () => [{ conversationId: "chat", routingMetadata: metadata }];
    const runtime = { store: lock.store, getSession: async () => session, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
      markSessionClosing: async () => { calls.push("closing"); return session; },
      archiveSession: async () => { calls.push("archive"); return { ...session, status: "archived" }; } };
    const cancel = async (id, input, options) => {
      assert.equal(id, "session-1");
      assert.equal(options.runtime, runtime);
      assert.deepEqual(input, temporary ? { conversationId: "chat", messageId: "original" } : "original");
      await requireAgentWrite(runtime, id, async () => {
        calls.push("cancel");
        metadata.assistant_routing_request = JSON.stringify({ ...route, stopped: true });
      });
    };
    const service = createService({ project: { createRuntime: async () => runtime, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
      terminals: { cancelAssistantRoutingForSelection: cancel, cancelTemporaryConversationRouting: cancel,
        closeSessionTerminals: async (id, options) => {
          assert.equal(options.forgetConversationBinding, true, "an archived session's conversations leave memory");
          calls.push("stop-native");
        } },
      setupRunner: { isRunning: () => false, wait: () => null } });
    assert.equal((await service.archiveSession("session-1", {})).ok, true);
    assert.deepEqual(calls, ["cancel", "closing", "stop-native", "archive"]);
    assert.deepEqual(JSON.parse(metadata.assistant_routing_request), { ...route, stopped: true });
  }
});

test("archive cancellation failures retain the session and a reload retries cleanup", async () => {
  const lock = agentWriteLockHarness();
  const route = { messageId: "original", delivery: "pending", status: "working", helper: { conversationId: "owned-helper" } };
  const session = { sessionId: "session-1", status: "active", sourceReady: true,
    metadata: { assistant_routing_request: JSON.stringify(route) } };
  let cleanupFailed = true;
  let archived = false;
  const runtime = { store: lock.store, getSession: async () => session, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    markSessionClosing: async () => session,
    archiveSession: async () => { archived = true; return { ...session, status: "archived" }; } };
  const options = { project: { createRuntime: async () => runtime, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    terminals: { async cancelAssistantRoutingForSelection() {
      session.metadata.assistant_routing_request = JSON.stringify({ ...route, stopped: true });
      if (cleanupFailed) throw Object.assign(new Error("The routing helper could not be closed. Retry Close."), { code: "cleanup-failed" });
      session.metadata.assistant_routing_request = JSON.stringify({ ...route, stopped: true, helper: null });
    }, closeSessionTerminals: async () => {} },
    setupRunner: { isRunning: () => false, wait: () => null } };
  const failed = await createService(options).archiveSession("session-1", {});
  assert.equal(failed.code, "cleanup-failed");
  assert.equal(archived, false);
  assert.equal(JSON.parse(session.metadata.assistant_routing_request).helper.conversationId, "owned-helper");
  cleanupFailed = false;
  assert.equal((await createService(options).archiveSession("session-1", {})).ok, true);
  assert.equal(archived, true);
});

test("archive preserves pin and renewal guards before cancelling routing and rejects replacement work", async () => {
  for (const guard of ["pinned", "renewal", "replacement", "stopped-replacement", "preparation"]) {
    const lock = agentWriteLockHarness();
    const session = { sessionId: "session-1", status: "active", sourceReady: true,
      metadata: { assistant_routing_request: JSON.stringify({ messageId: "original", delivery: "pending", status: "working" }) } };
    let cancelled = 0;
    let preparing = false;
    if (guard === "pinned") lock.store.assertSessionNotPinned = async () => { throw new Error("Unpin this session first."); };
    if (guard === "renewal") lock.store.listSessionsForRenewal = async () => [{ status: "renewal_pending", metadata: { renewed_from: "session-1" } }];
    const service = createService({ project: { createRuntime: async () => ({ store: lock.store, getSession: async () => session, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
      markSessionClosing: async () => { assert.fail("must not close"); } }), createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
      terminals: { async cancelAssistantRoutingForSelection() {
        cancelled++;
        session.metadata.assistant_routing_request = JSON.stringify({ messageId: "replacement", delivery: "pending", status: "working",
          stopped: guard === "stopped-replacement" });
        preparing = guard === "preparation";
      } }, setupRunner: { isRunning: () => preparing, wait: () => null } });
    const result = await service.archiveSession("session-1", {});
    assert.equal(result.ok, false);
    assert.equal(cancelled, ["pinned", "renewal"].includes(guard) ? 0 : 1);
    if (["replacement", "stopped-replacement"].includes(guard)) {
      assert.equal(result.code, "vibe64_assistant_routing_pending");
      assert.equal(result.error, "Chat routing changed while closing. Retry archive to cancel its remaining work.");
    }
    if (guard === "preparation") assert.equal(result.code, "vibe64_workspace_setup_running");
  }
});

test("an active Save keeps archiving out with its repository lock", async () => {
  const lock = agentWriteLockHarness();
  let finishSave;
  let saveStarted;
  const saveStartedPromise = new Promise((resolve) => {
    saveStarted = resolve;
  });
  const saveFinishedPromise = new Promise((resolve) => {
    finishSave = resolve;
  });
  const calls = [];
  const session = {
    sessionId: "session-1",
    sourceReady: true,
    status: "active"
  };
  const runtime = {
    async archiveSession() {
      calls.push("archive");
      session.status = "archived";
      return { ...session };
    },
    async clearSessionClosing() {
      calls.push("clear-closing");
    },
    async getSession() {
      return { ...session };
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async markSessionClosing() {
      calls.push("closing");
    },
    store: lock.store
  };
  const service = createService({
    project: {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async closeSessionTerminals() {
        calls.push("terminals");
      }
    },
    setupRunner: {
      isRunning: () => false,
      wait: () => null
    }
  });

  // A Save holds the session's repository lock for its whole run.
  const saving = runVibe64SessionRepositoryExclusive(runtime, "session-1", async () => {
    calls.push("save-started");
    saveStarted();
    await saveFinishedPromise;
    calls.push("save-finished");
  });
  await saveStartedPromise;

  const blocked = await service.archiveSession("session-1", {});
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "vibe64_agent_write_mode_busy");
  assert.equal(blocked.retryable, true);
  assert.deepEqual(calls, ["save-started"]);

  finishSave();
  await saving;
  const archived = await service.archiveSession("session-1", {});
  assert.equal(archived.ok, true);
  assert.deepEqual(calls, [
    "save-started",
    "save-finished",
    "closing",
    "terminals",
    "archive"
  ]);
  // The refused archive stopped at the repository lock; the next took it, then the agent-write lock.
  assert.deepEqual(lock.attempts.map((attempt) => attempt.operationName), [
    "session-repository-write",
    "session-repository-write",
    "session-repository-write",
    "agent-write-mode"
  ]);
});

test("active archiving keeps Save out with its repository lock", async () => {
  const lock = agentWriteLockHarness();
  let finishCleanup;
  let cleanupStarted;
  const cleanupStartedPromise = new Promise((resolve) => {
    cleanupStarted = resolve;
  });
  const cleanupFinishedPromise = new Promise((resolve) => {
    finishCleanup = resolve;
  });
  const calls = [];
  const runtime = {
    async archiveSession() {
      calls.push("archive");
      return { sessionId: "session-1", status: "archived" };
    },
    async clearSessionClosing() {},
    async getSession() {
      return { sessionId: "session-1", sourceReady: true, status: "active" };
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async markSessionClosing() {
      calls.push("closing");
    },
    store: lock.store
  };
  const service = createService({
    project: {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async closeSessionTerminals() {
        calls.push("terminals-started");
        cleanupStarted();
        await cleanupFinishedPromise;
        calls.push("terminals-finished");
      }
    },
    setupRunner: {
      isRunning: () => false,
      wait: () => null
    }
  });

  const archiving = service.archiveSession("session-1", {});
  await cleanupStartedPromise;
  let saveRan = false;
  const save = await runVibe64SessionRepositoryExclusive(runtime, "session-1", async () => {
    saveRan = true;
  });
  assert.equal(save.acquired, false);
  assert.equal(save.value.code, "vibe64_agent_write_mode_busy");
  assert.equal(save.value.retryable, true);
  assert.equal(saveRan, false);

  finishCleanup();
  const archived = await archiving;
  assert.equal(archived.ok, true);
  assert.deepEqual(calls, [
    "closing",
    "terminals-started",
    "terminals-finished",
    "archive"
  ]);
});

test("failed archiving cleanup releases the agent-write lock for retry", async () => {
  const lock = agentWriteLockHarness();
  const calls = [];
  let cleanupAttempt = 0;
  const runtime = {
    async archiveSession() {
      calls.push("archive");
      return { sessionId: "session-1", status: "archived" };
    },
    async clearSessionClosing() {
      calls.push("clear-closing");
    },
    async getSession() {
      return { sessionId: "session-1", sourceReady: true, status: "active" };
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async markSessionClosing() {
      calls.push("closing");
    },
    store: lock.store
  };
  const service = createService({
    project: {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async closeSessionTerminals() {
        cleanupAttempt += 1;
        calls.push(`terminals:${cleanupAttempt}`);
        if (cleanupAttempt === 1) {
          const error = new Error("Temporary assistant cleanup failed.");
          error.code = "vibe64_test_cleanup_failed";
          throw error;
        }
      }
    },
    setupRunner: {
      isRunning: () => false,
      wait: () => null
    }
  });

  const failed = await service.archiveSession("session-1", {});
  assert.equal(failed.ok, false);
  assert.equal(failed.code, "vibe64_test_cleanup_failed");
  assert.deepEqual(calls, ["closing", "terminals:1", "clear-closing"]);

  const retried = await service.archiveSession("session-1", {});
  assert.equal(retried.ok, true);
  assert.deepEqual(calls, [
    "closing",
    "terminals:1",
    "clear-closing",
    "closing",
    "terminals:2",
    "archive"
  ]);
});

test("concurrent archiving has one cleanup owner", async () => {
  const lock = agentWriteLockHarness();
  let finishCleanup;
  let cleanupStarted;
  const cleanupStartedPromise = new Promise((resolve) => {
    cleanupStarted = resolve;
  });
  const cleanupFinishedPromise = new Promise((resolve) => {
    finishCleanup = resolve;
  });
  let archiveCount = 0;
  let cleanupCount = 0;
  const runtime = {
    async archiveSession() {
      archiveCount += 1;
      return { sessionId: "session-1", status: "archived" };
    },
    async clearSessionClosing() {},
    async getSession() {
      return { sessionId: "session-1", sourceReady: true, status: "active" };
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async markSessionClosing() {},
    store: lock.store
  };
  const service = createService({
    project: {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async closeSessionTerminals() {
        cleanupCount += 1;
        cleanupStarted();
        await cleanupFinishedPromise;
      }
    },
    setupRunner: {
      isRunning: () => false,
      wait: () => null
    }
  });

  const first = service.archiveSession("session-1", {});
  await cleanupStartedPromise;
  const second = await service.archiveSession("session-1", {});
  assert.equal(second.ok, false);
  assert.equal(second.code, "vibe64_agent_write_mode_busy");
  assert.equal(cleanupCount, 1);
  assert.equal(archiveCount, 0);

  finishCleanup();
  const archived = await first;
  assert.equal(archived.ok, true);
  assert.equal(cleanupCount, 1);
  assert.equal(archiveCount, 1);
});

test("archiving a session releases its managed resources after terminals stop", async () => {
  const calls = [];
  const session = {
    sessionId: "session-1",
    sourcePath: "/srv/session-1/source",
    status: "active"
  };
  const runtime = {
    store: { async assertSessionNotPinned() {}, async writeMetadataValue() {}, async listSessionsForRenewal() { return []; }, async listSessionConversations() { return []; },
      async runSessionExclusive(_sessionId, _operationName, operation) { return { acquired: true, value: await operation() }; } },
    async archiveSession() {
      calls.push("archive");
      return { ...session, status: "archived" };
    },
    async clearSessionClosing() {},
    async getSession() {
      return session;
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async markSessionClosing() {
      calls.push("closing");
    }
  };
  const service = createService({
    project: {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); },
      async releaseSessionResources(input) {
        calls.push(`resources:${input.sessionId}`);
        return { ok: true };
      }
    },
    terminals: {
      async closeSessionTerminals() {
        calls.push("terminals");
      }
    },
    setupRunner: {
      isRunning: () => false,
      wait: () => null
    }
  });

  const result = await service.archiveSession("session-1", {});
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["closing", "terminals", "resources:session-1", "archive"]);
});

/** The sessions service over one session whose archive stops its terminals once the test lets it. */
function archivingWorld() {
  const calls = [];
  const stopped = Promise.withResolvers();
  const session = { sessionId: "session-1", sourcePath: "/srv/session-1/source", status: "active" };
  const runtime = {
    store: { async assertSessionNotPinned() {}, async writeMetadataValue() {}, async listSessionsForRenewal() { return []; }, async listSessionConversations() { return []; },
      async runSessionExclusive(_sessionId, _operationName, operation) { return { acquired: true, value: await operation() }; } },
    async archiveSession() {
      calls.push("archive");
      return { ...session, status: "archived" };
    },
    async clearSessionClosing() {},
    async getSession() { return session; },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async markSessionClosing() { calls.push("closing"); }
  };
  const service = createService({
    project: {
      async createRuntime() { return runtime; },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); },
      async releaseSessionResources() { return { ok: true }; }
    },
    terminals: {
      async closeSessionTerminals() {
        calls.push("terminals");
        await stopped.promise;
      }
    },
    setupRunner: { isRunning: () => false, wait: () => null },
    answerMs: HELD_MS
  });
  return { calls, service, stopTerminals: () => stopped.resolve() };
}

test("an archive the page names answers within its held window while the session's work stops, and its repeat joins it, then reads its outcome",
  async () => {
    const world = archivingWorld();
    const input = { requestId: "66666666-6666-4666-8666-666666666666" };
    const first = await answeredWithin(world.service.startSessionArchive("session-1", input), ANSWER_MS,
      "Archiving waited for the session's work to stop");
    assert.deepEqual(first, { ok: true, archiving: true, requestId: input.requestId, waitingFor: "stopping" });
    const repeated = await answeredWithin(world.service.startSessionArchive("session-1", { ...input, repeat: true }),
      ANSWER_MS, "The repeat waited for the archive");
    assert.equal(repeated.archiving, true, JSON.stringify(repeated));
    assert.deepEqual(world.calls, ["closing", "terminals"], "a repeat never archives a second time");
    world.stopTerminals();
    const archived = await answeredWithin(world.service.startSessionArchive("session-1", { ...input, repeat: true }),
      ANSWER_MS, "The repeat after the archive ended waited");
    assert.equal(archived.ok, true, JSON.stringify(archived));
    assert.equal(archived.status, "archived");
    assert.deepEqual(world.calls, ["closing", "terminals", "archive"]);
  });

test("a repeated archive this editor does not hold archives nothing and says to check the session list", async () => {
  const world = archivingWorld();
  const repeated = await world.service.startSessionArchive("session-1", {
    repeat: true,
    requestId: "77777777-7777-4777-8777-777777777777"
  });
  assert.equal(repeated.ok, false, JSON.stringify(repeated));
  assert.equal(repeated.code, "vibe64_session_archive_not_followed");
  assert.match(repeated.error, /session list/u);
  assert.deepEqual(world.calls, []);
});

test("archiving a source-creation failure does not release resources that were never provisioned", async () => {
  const calls = [];
  const session = {
    metadata: {
      source_creation_failed: "yes"
    },
    sessionId: "failed-source",
    sourceReady: false,
    status: "blocked"
  };
  const runtime = {
    store: { async assertSessionNotPinned() {}, async writeMetadataValue() {}, async listSessionsForRenewal() { return []; }, async listSessionConversations() { return []; },
      async runSessionExclusive(_sessionId, _operationName, operation) { return { acquired: true, value: await operation() }; } },
    async archiveSession() {
      calls.push("archive");
      return { ...session, status: "archived" };
    },
    async clearSessionClosing() {},
    async getSession() {
      return session;
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async markSessionClosing() {
      calls.push("closing");
    }
  };
  const service = createService({
    project: {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); },
      async releaseSessionResources() {
        calls.push("resources");
        throw new Error("resources must not be released");
      }
    },
    terminals: {
      async closeSessionTerminals() {
        calls.push("terminals");
      }
    },
    setupRunner: {
      isRunning: () => false,
      wait: () => null
    }
  });

  const result = await service.archiveSession("failed-source", {});
  assert.equal(result.ok, true);
  assert.deepEqual(calls, ["closing", "terminals", "archive"]);
});

async function answeredWithin(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

// The held answer window is shortened to HELD_MS, so these tests never sleep the editor's real two seconds. The work
// each test holds stays unresolved until the held answer has come back, so a service that waited for it could never
// answer: ANSWER_MS only turns that hang into a named failure, well inside the 10 s per-test limit, and is far above
// anything a loaded test machine stalls for.
const HELD_MS = 20;
const ANSWER_MS = 8_000;

test("a session the page creates answers within its held window while its source is made, and its repeat joins it, then reads the session",
  async () => {
    await withTemporaryRoot(async (root) => {
      const made = Promise.withResolvers();
      const harness = sessionCreationPolicyHarness({ answerMs: HELD_MS, projectRuntimeRoot: projectRuntimeRoot(root),
        beforeCreate: () => made.promise });
      const input = { requestId: "44444444-4444-4444-8444-444444444444", vibe64User: { username: "owner", role: "owner" } };
      const first = await answeredWithin(harness.service.startSessionCreation(input), ANSWER_MS,
        "Creating a session waited for its source");
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.equal(first.creating, true, JSON.stringify(first));
      assert.equal(first.requestId, input.requestId);
      assert.equal(first.waitingFor, "source");
      const repeated = await answeredWithin(harness.service.startSessionCreation({ ...input, repeat: true }), ANSWER_MS,
        "The repeat waited for the creation");
      assert.equal(repeated.creating, true, JSON.stringify(repeated));
      assert.equal(harness.creationInputs.length, 1, "a repeat never creates a second session");
      made.resolve();
      const created = await answeredWithin(harness.service.startSessionCreation({ ...input, repeat: true }), ANSWER_MS,
        "The repeat after the creation ended waited");
      assert.equal(created.ok, true, JSON.stringify(created));
      assert.equal(created.sessionId, "session-1");
      assert.equal(harness.creationInputs.length, 1);
    });
  });

test("a repeated session creation this editor does not hold creates nothing and says to check the session list", async () => {
  const harness = sessionCreationPolicyHarness();
  const repeated = await harness.service.startSessionCreation({
    repeat: true,
    requestId: "55555555-5555-4555-8555-555555555555",
    vibe64User: { username: "owner", role: "owner" }
  });
  assert.equal(repeated.ok, false, JSON.stringify(repeated));
  assert.equal(repeated.code, "vibe64_session_creation_not_followed");
  assert.match(repeated.error, /session list/u);
  assert.equal(harness.runtimeCreations, 0);
  assert.equal(harness.creationInputs.length, 0);
});

test("session creation resolves a partial selection before checking access", async () => {
  let catalogResolutions = 0;
  const resolvedSelection = {
    agentId: "codex",
    catalogRevision: "sha256:cd4f63e20cf4c9a130dc9581a295517e1273bc501b166d9d4a0ba8e6bec54729",
    engineId: "codex",
    modelId: VIBE64_CODEX_DEFAULT_MODEL,
    modelProviderId: "openai",
    schema: "vibe64.assistant-selection.v1",
    variantId: VIBE64_CODEX_DEFAULT_THINKING
  };
  const denied = new Error("Only the workspace owner can use this personal AI connection.");
  denied.code = "vibe64_assistant_owner_required";
  denied.statusCode = 403;
  const harness = sessionCreationPolicyHarness({
    async requireAssistantSelectionAccess(selection, options) {
      assert.deepEqual(selection, resolvedSelection);
      assert.equal(options.vibe64User.username, "owner");
      throw denied;
    },
    async resolveAssistantSelection(selection) {
      catalogResolutions += 1;
      assert.deepEqual(selection, { engineId: "codex" });
      return resolvedSelection;
    }
  });

  const result = await harness.service.createSession({
    assistantSelection: { engineId: "codex" },
    vibe64User: { username: "owner", role: "owner" }
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_assistant_owner_required");
  assert.equal(catalogResolutions, 1);
  assert.equal(harness.runtimeCreations, 0);
  assert.equal(harness.creationInputs.length, 0);
  assert.equal(harness.openSessions.length, 0);
});

for (const chooseBranch of [false, true]) {
  test(`a member's new chat starts on the owner's main AI without using their access (branch=${chooseBranch})`, async () => {
    await withTemporaryRoot(async (targetRoot) => {
      const actor = { role: "member", username: "collaborator" };
      const calls = [];
      const repositoryBranch = { name: "feature/review", fromBranch: "main", expectedCommit: "a".repeat(40) };
      const harness = sessionCreationPolicyHarness({ projectRuntimeRoot: projectRuntimeRoot(targetRoot),
        initializeModelRouting: async (input) => { calls.push(["setup", input]); return { ok: true }; },
        resolveAssistantPurpose: async (input, options) => {
          calls.push(["resolve", input, options]);
          return { available: true, effectiveSelection: initialPlanSelection, connectionIdentity: "shared-key" };
        },
        requireAssistantSelectionAccess: async (selection, options) => { calls.push(["access", selection, options]); }
      });
      harness.project.resolveSessionBranch = async (input) => {
        assert.equal(chooseBranch, true, "Default session creation must not inspect branches");
        assert.deepEqual(input, { selection: repositoryBranch, vibe64User: actor });
        return { name: repositoryBranch.name, commit: repositoryBranch.expectedCommit };
      };
      const result = await harness.service.createSession({ vibe64User: actor,
        ...(chooseBranch ? { repositoryBranch } : {}) });
      assert.equal(result.ok, true, result.error);
      assert.deepEqual(calls, [
        ["setup", { vibe64User: actor }],
        ["resolve", { purpose: "senior" }, { vibe64User: { role: "owner" } }]
      ]);
      assert.deepEqual(JSON.parse(harness.creationInputs[0].metadata.assistant_routing),
        { mode: "auto", ...defaultSteps });
      assert.deepEqual(vibe64AssistantSelectionFromMetadata(harness.creationInputs[0].metadata), initialPlanSelection);
      assert.equal(harness.creationInputs[0].metadata.repository_branch, chooseBranch ? repositoryBranch.name : undefined);
      assert.deepEqual(harness.creationInputs[0].sourceContext, {
        ...(chooseBranch ? { expectedCommit: repositoryBranch.expectedCommit } : {}), vibe64User: actor
      });
    });
  });
}

test("a starting model makes the owner's main chat Custom and a member cannot choose one", async () => {
  await withTemporaryRoot(async (root) => {
    const owner = { username: "owner", role: "owner" };
    const harness = sessionCreationPolicyHarness({ projectRuntimeRoot: projectRuntimeRoot(root),
      resolveAssistantSelection: async () => initialPlanSelection });
    const result = await harness.service.createSession({ vibe64User: owner, assistantSelection: { engineId: "opencode" } });
    assert.equal(result.ok, true, result.error);
    const preferences = JSON.parse(harness.creationInputs[0].metadata.assistant_routing);
    assert.equal(preferences.mode, "custom");
    assert.deepEqual(preferences.override, initialPlanSelection);
    const member = await harness.service.createSession({ vibe64User: { username: "member", role: "member" },
      assistantSelection: { engineId: "opencode" } });
    assert.equal(member.code, "vibe64_main_chat_model_owner_only");
    assert.equal(harness.creationInputs.length, 1);
  });
});

test("a model chosen in Custom starts the new chat on it, checked against Custom's own catalogue", async () => {
  // Custom lists every connected model; the saved connection view holds only
  // each provider's verified default, under a different catalogue revision.
  const live = `sha256:${"b".repeat(64)}`;
  const reads = [];
  const manager = createSessionAgentManager({ ...sessionAgentManagerDefaults, providers: [{ id: "opencode", transportId: "opencode_server",
    async capabilities(_context, input) {
      reads.push(input);
      const savedOnly = input.configuredOnly === "true";
      return { engineId: "opencode", transportId: "opencode_server", revision: savedOnly ? `sha256:${"c".repeat(64)}` : live,
        agents: [{ id: "build", mode: "primary" }], modelProviders: [{ id: "deepseek", connected: true, models: [
          { id: "deepseek-flash", status: "available", variants: [] },
          ...(savedOnly ? [] : [{ id: "deepseek-v4-pro", status: "available", variants: [{ id: "high", label: "High" }] }])
        ] }] };
    } }] });
  const chosen = { agentId: "build", catalogRevision: live, engineId: "opencode", modelId: "deepseek-v4-pro",
    modelProviderId: "deepseek", variantId: "high" };
  await withTemporaryRoot(async (root) => {
    const harness = sessionCreationPolicyHarness({ projectRuntimeRoot: projectRuntimeRoot(root),
      resolveAssistantSelection: (input, options) => manager.resolveSelection(input, options) });
    const result = await harness.service.createSession({ vibe64User: { username: "owner", role: "owner" }, assistantSelection: chosen });
    assert.equal(result.ok, true, result.error);
    const preferences = JSON.parse(harness.creationInputs[0].metadata.assistant_routing);
    assert.equal(preferences.mode, "custom");
    assert.deepEqual(preferences.override, { ...chosen, schema: "vibe64.assistant-selection.v1" });
    assert.equal(reads.some((input) => input.configuredOnly), false);
  });
});

test("unavailable routing and failed initialization do not create a session", async () => {
  for (const failedSetup of [true, false]) {
    const harness = sessionCreationPolicyHarness({
      initializeModelRouting: async () => failedSetup ? { ok: false, error: "Reload routing", code: "vibe64_assistant_routing_stale" } : { ok: true },
      resolveAssistantPurpose: async () => ({ available: false, message: "Plan unavailable", reasonCode: "vibe64_assistant_routing_invalid" }),
      requireAssistantSelectionAccess: async () => { assert.fail("No available destination to authorize"); }
    });
    const result = await harness.service.createSession({});
    assert.equal(result.ok, false);
    assert.equal(result.code, failedSetup ? "vibe64_assistant_routing_stale" : "vibe64_assistant_routing_invalid");
    assert.equal(harness.runtimeCreations, 0);
  }
});

test("assistant selection can recover from an unavailable current choice before checking target access", async () => {
  const lock = agentWriteLockHarness();
  const metadataWrites = [];
  let agentStateCalls = 0;
  let catalogResolutions = 0;
  const currentSelection = {
    agentId: "codex",
    catalogRevision: "sha256:cd4f63e20cf4c9a130dc9581a295517e1273bc501b166d9d4a0ba8e6bec54729",
    engineId: "codex",
    modelId: VIBE64_CODEX_DEFAULT_MODEL,
    modelProviderId: "openai",
    schema: "vibe64.assistant-selection.v1",
    variantId: VIBE64_CODEX_DEFAULT_THINKING
  };
  const session = {
    metadata: {
      assistant_selection: JSON.stringify(currentSelection)
    },
    sessionId: "session-1",
    status: "active"
  };
  const requestedSelection = {
    ...currentSelection,
    modelId: "gpt-5.6-codex"
  };
  const denied = new Error("Only the workspace owner can use this personal AI connection.");
  denied.code = "vibe64_assistant_owner_required";
  denied.statusCode = 403;
  const runtime = {
    async getSession() {
      return session;
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    store: {
      ...lock.store,
      async writeMetadataValue(...args) {
        metadataWrites.push(args);
      }
    }
  };
  const service = createService({
    project: {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {
      async agentSessionState() {
        agentStateCalls += 1;
        return null;
      },
      async requireAssistantAccess() {
        throw new Error("The unavailable current selection must not block recovery.");
      },
      async requireAssistantSelectionAccess(selection, options) {
        assert.deepEqual(selection, requestedSelection);
        assert.equal(options.vibe64User.username, "owner");
        throw denied;
      },
      async resolveAssistantSelection(selection) {
        catalogResolutions += 1;
        assert.deepEqual(selection, {
          engineId: "codex",
          modelId: requestedSelection.modelId
        });
        return requestedSelection;
      }
    }
  });

  const result = await service.updateAssistantSelection("session-1", {
    assistantSelection: { modelId: requestedSelection.modelId },
    vibe64User: { username: "owner", role: "owner" }
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "vibe64_assistant_owner_required");
  assert.equal(catalogResolutions, 1);
  assert.equal(agentStateCalls, 0);
  assert.deepEqual(metadataWrites, []);
});

test("assistant selection checks destination access and prepares routing before publishing the new selection", async () => {
  for (const target of ["opencode", "deepseek", "zai-coding-plan"]) {
    const changesEngine = target === "opencode";
    for (const failure of changesEngine ? ["active", "goal", "shutdown", ""] : ["active", "goal", ""]) {
      const lock = agentWriteLockHarness();
      const operations = [];
      const events = [];
      const current = { agentId: "codex", catalogRevision: `sha256:${"a".repeat(64)}`, engineId: "codex",
        modelId: VIBE64_CODEX_DEFAULT_MODEL, modelProviderId: "openai", schema: "vibe64.assistant-selection.v1", variantId: "high" };
      const next = target === "opencode"
        ? { ...current, agentId: "build", engineId: "opencode", modelProviderId: "deepseek", modelId: "deepseek-chat" }
        : { ...current, modelProviderId: target, modelId: target === "deepseek" ? "deepseek-flash" : "glm-5.3" };
      const session = { sessionId: "session-1", projectSlug: "project-a", status: "active", metadata: { assistant_selection: JSON.stringify(current) } };
      const runtime = { async getSession() { return session; }, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }, store: { ...lock.store,
        async writeMetadataValue(_id, name, value) { operations.push("write"); session.metadata[name] = value; }
      } };
      const service = createService({
        // Session changes only; each also sends its project's pages a summary.
        publishSessionChanged: createSessionChangedPublisher({ events: { publish(event) { if (event.type === "entity.changed") events.push(event); } } }),
        project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } }, terminals: {
        async resolveAssistantSelection() { return next; },
        async requireAssistantAccess() { throw new Error("Do not authorize the disconnected old account"); },
        async requireAssistantSelectionAccess(value) { assert.equal(value.modelProviderId, next.modelProviderId); operations.push("access"); },
        async agentSessionState() { operations.push("state"); return { turn: { active: failure === "active" }, goal: failure === "goal" ? { status: "active" } : null }; },
        async applyGoalSelection(id, selection) {
          assert.equal(id, session.sessionId); assert.deepEqual(selection, next); operations.push("future");
        },
        async prepareRoutingSelection(id, selection, context) {
          assert.equal(id, session.sessionId);
          assert.equal(context.session, session);
          assert.deepEqual(selection, next);
          operations.push("prepare");
          if (failure === "shutdown") throw Object.assign(new Error("Stop failed."), { code: "stop-failed" });
        }
      } });
      const result = await service.updateAssistantSelection(session.sessionId, {
        assistantSelection: next, originId: "owner-browser", vibe64User: { role: "owner", username: "owner" }
      });
      if (["active", "goal"].includes(failure)) {
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.deepEqual(JSON.parse(session.metadata.assistant_selection), current);
        assert.deepEqual(JSON.parse(session.metadata.assistant_routing), { mode: "custom", ...customSteps, override: next });
        // A turn or goal still running never prepares the new selection, only records it for later.
        assert.ok(!operations.includes("prepare"), operations.join(","));
        assert.deepEqual(operations, ["access", "state", "future", "write"]);
        assert.equal(events.length, 1);
      } else if (failure) {
        assert.equal(result.ok, false, JSON.stringify(result));
        assert.deepEqual(JSON.parse(session.metadata.assistant_selection), current);
        assert.ok(!operations.includes("write"));
        assert.equal(events.length, 0);
        assert.deepEqual(operations, ["access", "state", "prepare"]);
      } else {
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(JSON.parse(session.metadata.assistant_selection).modelProviderId, next.modelProviderId);
        assert.deepEqual(JSON.parse(session.metadata.assistant_routing), { mode: "custom", ...customSteps, override: next });
        assert.deepEqual(operations, ["access", "state", "prepare", "write", "write"]);
        assert.equal(events.length, 1);
        assert.deepEqual(events[0].realtime.audience, { room: "vibe64:project:project-a:session:session-1" });
        assert.equal(events[0].realtime.event, "vibe64.session.changed");
        assert.deepEqual(events[0].realtime.payload, {
          projectSlug: "project-a", sessionId: "session-1", status: "active",
          originId: "owner-browser", reason: "session-assistant-selection-updated"
        });
      }
    }
  }
});

test("assistant model-access updates delegate the authenticated owner to the host seam", async () => {
  const calls = [];
  const service = createService({
    project: {},
    terminals: {
      async updateAssistantModelAccess(input, options) {
        calls.push({ input, options });
        return { connection: { id: input.modelProviderId }, ok: true };
      }
    }
  });

  const result = await service.updateAssistantModelAccess({
    engineId: "opencode",
    modelProviderId: "zai",
    unlocked: true,
    vibe64User: { role: "owner", username: "ada" }
  });

  assert.equal(result.ok, true);
  assert.deepEqual(calls, [{
    input: {
      engineId: "opencode",
      modelProviderId: "zai",
      unlocked: true
    },
    options: {
      vibe64User: { role: "owner", username: "ada" }
    }
  }]);
});

test("session listing reports unavailable sessions separately without changing creation policy inputs", async () => {
  const healthy = { sessionId: "healthy", status: "active", revision: 7 };
  const unavailable = { sessionId: "missing", unavailable: { code: "vibe64_session_source_required", message: "Missing checkout." } };
  const creation = { canCreate: true };
  const limits = { openSessionCount: 1 };
  const service = createService({
    project: {
      async createRuntime() {
        return {
          store: { async listSessionsForRenewal() { return []; }, async readAgentRunActivity() { return { active: false }; } },
          async listSessionSummaries(options) {
            assert.deepEqual(options, { statusGroup: "open", includeUnavailable: true });
            return [unavailable, healthy];
          }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); },
      async developmentDatabasePolicy({ openSessions }) {
        assert.deepEqual(openSessions, [healthy]);
        return { creation, limits };
      }
    },
    terminals: {},
    setupRunner: { isRunning: () => false, wait: () => null }
  });
  assert.deepEqual(await service.listSessions({}), {
    ok: true, sessions: [{ ...healthy, agentActivity: { active: false, revision: 7 }, planChecking: false }],
    unavailableSessions: [unavailable], creation, lastOpenedSessionId: "", limits
  });
});

test("session listing reads saved activity without opening chats and isolates unreadable activity", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createVibe64SessionStore({ projectContextRoot: targetRoot, projectRuntimeRoot: projectRuntimeRoot(targetRoot) });
    for (const [sessionId, runId, state] of [
      ["codex", "codex_app_server", "active"],
      ["claude", "claude_stream_json", "finalizing"],
      ["opencode", "opencode_server", "starting"],
      ["idle", "codex_app_server", "completed"],
      ["new", "", ""],
      ["unreadable", "", ""]
    ]) {
      await store.createSession({ runtimeKind: "genesis", sessionId });
      if (runId) await store.writeAgentRunEvent(sessionId, runId, { patch: { state } });
    }
    const summaries = await store.listSessionSummaries({ statusGroup: "open" });
    const runtime = {
      listSessionSummaries: store.listSessionSummaries,
      store: {
        async listSessionsForRenewal() { return []; },
        async readAgentRunActivity(id) {
          if (id === "unreadable") throw new Error("Activity record unreadable");
          return store.readAgentRunActivity(id);
        }
      }
    };
    const service = createService({
      project: {
        async createRuntimeWithoutSource() {
          return runtime;
        },
        async developmentDatabasePolicy() { return { creation: {}, limits: {} }; }
      },
      terminals: {},
      setupRunner: { isRunning: () => false, wait: () => null }
    });
    const result = await service.listSessions({});
    assert.equal(result.ok, true);
    assert.deepEqual(result.sessions, summaries.map((session) => ({
      ...session,
      agentActivity: {
        active: session.sessionId === "unreadable" ? null : ["codex", "claude", "opencode"].includes(session.sessionId),
        revision: session.revision
      },
      // No terminals service here, so no plan can be read as Checking.
      planChecking: false
    })));
    assert.deepEqual(await store.listSessionSummaries({ statusGroup: "open" }), summaries);
  });
});

test("archived session history is ordered by archive time with a stable session-id tie-break", async () => {
  const requestedOptions = [];
  const unavailable = { sessionId: "unsupported", unavailable: { code: "vibe64_session_runtime_unsupported", message: "Unsupported format." } };
  const service = createService({
    project: {
      async createRuntime() {
        return {
          async listSessionSummaries(options) {
            requestedOptions.push(options);
            return [
              unavailable,
              { archivedAt: "2026-09-02T10:00:00.000Z", sessionId: "2026-09-02", status: "archived" },
              { archivedAt: "2026-09-04T10:00:00.000Z", sessionId: "session-a", status: "archived" },
              { archivedAt: "2026-09-04T10:00:00.000Z", sessionId: "session-z", status: "archived" },
              { archivedAt: "2026-09-05T10:00:00.000Z", sessionId: "2026-08-01", status: "archived" }
            ];
          }
        };
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {},
    setupRunner: {
      isRunning: () => false,
      wait: () => null
    }
  });

  const result = await service.listArchivedSessions();

  assert.equal(result.ok, true);
  assert.deepEqual(requestedOptions, [{ statusGroup: "archived", includeUnavailable: true }]);
  assert.deepEqual(result.unavailableSessions, [unavailable]);
  assert.deepEqual(result.sessions.map(({ sessionId }) => sessionId), [
    "2026-08-01",
    "session-z",
    "session-a",
    "2026-09-02"
  ]);
  assert.equal(Object.hasOwn(result, "creation"), false);
  assert.equal(Object.hasOwn(result, "limits"), false);
});

test("session responses enforce the ordinary three-session policy on the server", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const harness = sessionCreationPolicyHarness({
      initialSessions: [
        { sessionId: "session-1" },
        { sessionId: "session-2" }
      ],
      managed: true,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      scope: "session"
    });

    const available = await harness.service.listSessions({});
    assert.deepEqual(available.creation, {
      canCreate: true,
      mode: "direct",
      showCreateAction: true
    });
    assert.deepEqual(available.limits, {
      maxOpenSessions: 3,
      openSessionCount: 2
    });

    const third = await harness.service.createSession({});
    assert.equal(third.ok, true);
    assert.equal(third.sessionId, "session-3");
    assert.equal(third.creation.canCreate, false);
    assert.equal(third.creation.showCreateAction, true);
    assert.deepEqual(third.limits, {
      maxOpenSessions: 3,
      openSessionCount: 3
    });

    const rejected = await harness.service.createSession({});
    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, "vibe64_session_creation_limit");
    assert.deepEqual(rejected.details, {
      code: "vibe64_session_creation_limit",
      maxOpenSessions: 3,
      openSessionCount: 3
    });
    assert.equal(vibe64StatusCode(rejected), 409);
    assert.equal(harness.creationInputs.length, 1);
    assert.equal(harness.openSessions.length, 3);
  });
});

test("shared database override admits the third session and rejects a fourth on the server", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const harness = sessionCreationPolicyHarness({
      initialSessions: [{ sessionId: "session-1" }, { sessionId: "session-2" }],
      managed: true, scope: "project", allowSharedDatabaseSessions: true,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot)
    });
    assert.equal((await harness.service.listSessions({})).creation.canCreate, true);
    const third = await harness.service.createSession({});
    assert.equal(third.ok, true, JSON.stringify(third));
    assert.equal(third.limits.maxOpenSessions, 3);
    const fourth = await harness.service.createSession({});
    assert.equal(fourth.ok, false);
    assert.equal(fourth.code, "vibe64_session_creation_limit");
    assert.equal(harness.creationInputs.length, 1);
    assert.equal(harness.openSessions.length, 3);
  });
});

test("concurrent shared-database creation admits one request and leaves no rejected record", async (t) => {
  await withTemporaryRoot(async (targetRoot) => {
    let releaseFirstCreation;
    let reportFirstCreation;
    const firstCreationStarted = new Promise((resolve) => {
      reportFirstCreation = resolve;
    });
    const firstCreationCanFinish = new Promise((resolve) => {
      releaseFirstCreation = resolve;
    });
    const harness = sessionCreationPolicyHarness({
      async beforeCreate() {
        reportFirstCreation();
        await firstCreationCanFinish;
      },
      managed: true,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      scope: "project"
    });

    // The second request meets the policy lock the first holds: its lock file cannot be made.
    const policyLock = path.join(projectRuntimeRoot(targetRoot), "locks", "session-policy.lock");
    const contended = Promise.withResolvers();
    const open = fsPromises.open;
    const observedOpen = t.mock.method(fsPromises, "open", async (...args) => {
      try {
        return await open(...args);
      } catch (error) {
        if (args[0] === policyLock && args[1] === "wx" && error.code === "EEXIST") {
          contended.resolve();
        }
        throw error;
      }
    });
    syncBuiltinESMExports();
    const first = harness.service.createSession({
      vibe64User: { username: "ada" }
    });
    await firstCreationStarted;
    const second = harness.service.createSession({
      vibe64User: { username: "grace" }
    });
    try {
      await Promise.race([
        contended.promise,
        second.then((outcome) => assert.fail(
          `The second creation settled without contending on the held policy lock: ${JSON.stringify(outcome)}`
        ))
      ]);
    } finally {
      observedOpen.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(harness.creationInputs.length, 1);

    releaseFirstCreation();
    const responses = await Promise.all([first, second]);
    const accepted = responses.find((response) => response.ok === true);
    const rejected = responses.find((response) => response.ok === false);

    assert.equal(accepted.sessionId, "session-1");
    assert.deepEqual(accepted.creation, {
      canCreate: false,
      disabledReason: "This project shares one development database. Archive its open session before creating another.",
      mode: "direct",
      showCreateAction: false
    });
    assert.deepEqual(accepted.limits, {
      maxOpenSessions: 1,
      openSessionCount: 1
    });
    assert.equal(rejected.code, "vibe64_session_creation_limit");
    assert.equal(vibe64StatusCode(rejected), 409);
    assert.deepEqual(rejected.details, {
      code: "vibe64_session_creation_limit",
      maxOpenSessions: 1,
      openSessionCount: 1
    });
    assert.equal(harness.creationInputs.length, 1);
    assertInitialPlanMetadata(harness.creationInputs[0].metadata, "ada");
    assert.deepEqual(harness.openSessions.map(({ sessionId, status }) => ({ sessionId, status })), [{
      sessionId: "session-1",
      status: "active"
    }]);
  });
});

test("an unfinished renewal durably reserves the shared-database session slot", async (t) => {
  for (const scenario of [
    {
      metadata: { renewal_quiesced_id: "renewal-1" },
      name: "quiesced before successor creation",
      sessionId: "renewal-source",
      status: "renewal_quiesced"
    },
    {
      metadata: {
        renewal_id: "renewal-1",
        renewed_from: "renewal-source"
      },
      name: "hidden successor transition",
      sessionId: "renewal-successor",
      status: "renewal_pending"
    }
  ]) {
    await t.test(scenario.name, async () => {
      await withTemporaryRoot(async (targetRoot) => {
        const harness = sessionCreationPolicyHarness({
          initialSessions: [{
            metadata: scenario.metadata,
            sessionId: scenario.sessionId,
            status: scenario.status
          }],
          managed: true,
          projectRuntimeRoot: projectRuntimeRoot(targetRoot),
          scope: "project"
        });

        const listed = await harness.service.listSessions({});
        assert.equal(listed.creation.canCreate, false);
        assert.equal(listed.creation.showCreateAction, false);
        assert.deepEqual(listed.limits, {
          maxOpenSessions: 1,
          openSessionCount: 1
        });
        const rejected = await harness.service.createSession({});
        assert.equal(rejected.code, "vibe64_session_creation_limit");
        assert.equal(harness.creationInputs.length, 0);
      });
    });
  }
});

test("shared-session admission releases its lock before workspace setup starts", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    let releaseSetup;
    let reportSetupStarted;
    const setupStarted = new Promise((resolve) => {
      reportSetupStarted = resolve;
    });
    const setupCanFinish = new Promise((resolve) => {
      releaseSetup = resolve;
    });
    const harness = sessionCreationPolicyHarness({
      managed: true,
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      scope: "project",
      async startWorkspaceSetup() {
        reportSetupStarted();
        await setupCanFinish;
        return { completion: null };
      }
    });

    const acceptedRequest = harness.service.createSession({});
    await setupStarted;
    const rejected = await harness.service.createSession({});

    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, "vibe64_session_creation_limit");
    assert.equal(vibe64StatusCode(rejected), 409);
    releaseSetup();
    const accepted = await acceptedRequest;
    assert.equal(accepted.ok, true);
    assert.equal(accepted.sessionId, "session-1");
  });
});

test("shared-session admission releases its lock before realtime publication", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    let releasePublication;
    let reportPublicationStarted;
    const publicationStarted = new Promise((resolve) => {
      reportPublicationStarted = resolve;
    });
    const publicationCanFinish = new Promise((resolve) => {
      releasePublication = resolve;
    });
    const harness = sessionCreationPolicyHarness({
      managed: true,
      async publishSessionChanged() {
        reportPublicationStarted();
        await publicationCanFinish;
      },
      projectRuntimeRoot: projectRuntimeRoot(targetRoot),
      scope: "project"
    });

    const acceptedRequest = harness.service.createSession({});
    await publicationStarted;
    const rejected = await harness.service.createSession({});

    assert.equal(rejected.ok, false);
    assert.equal(rejected.code, "vibe64_session_creation_limit");
    releasePublication();
    const accepted = await acceptedRequest;
    assert.equal(accepted.ok, true);
    assert.equal(accepted.sessionId, "session-1");
  });
});

test("internal reserved sessions carry the exact verified commit after an absence check under policy exclusion", async () => {
  for (const expectedCommit of ["a".repeat(40), "B".repeat(64)]) {
    await withTemporaryRoot(async (targetRoot) => {
      const actor = { username: "ada" };
      const sessionId = "training-pinned-session";
      const harness = sessionCreationPolicyHarness({ projectRuntimeRoot: projectRuntimeRoot(targetRoot) });
      let policyHeld = false;
      const events = [];
      const originalPolicy = harness.project.runProjectSessionPolicyExclusive;
      harness.project.runProjectSessionPolicyExclusive = (operation, options) => originalPolicy(async () => {
        policyHeld = true;
        try { return await operation(); } finally { policyHeld = false; }
      }, options);
      const originalAbsence = harness.runtime.store.assertSessionCreationAbsent;
      harness.runtime.store.assertSessionCreationAbsent = async (id) => {
        assert.equal(policyHeld, true);
        assert.equal(id, sessionId);
        assert.equal(harness.creationInputs.length, 0);
        events.push("absence");
        return originalAbsence(id);
      };
      const originalCreate = harness.runtime.createSession;
      harness.runtime.createSession = async (input) => {
        assert.equal(policyHeld, true);
        events.push("create");
        return originalCreate(input);
      };
      const created = await harness.service.createSession({ vibe64User: actor,
        sessionId: "untrusted-session", expectedCommit: "f".repeat(40)
      }, { sessionId, expectedCommit });
      assert.equal(created.ok, true, created.error);
      assert.equal(created.sessionId, sessionId);
      assert.deepEqual(events, ["absence", "create"]);
      assert.deepEqual(harness.creationInputs[0].sourceContext, { expectedCommit, vibe64User: actor });
      assertInitialPlanMetadata(harness.creationInputs[0].metadata, "ada");
    });
  }
});

test("internal commit validation refuses missing identity, incomplete objects and branch or PR overrides before preparation", async () => {
  const cases = [
    [{}, { expectedCommit: "a".repeat(40) }],
    ...[null, 40, "", "a".repeat(39), "a".repeat(41), "a".repeat(63), "g".repeat(40), ` ${"a".repeat(40)}`]
      .map(expectedCommit => [{}, { sessionId: "training-pinned-session", expectedCommit }]),
    [{ repositoryBranch: { name: "main" } }, { sessionId: "training-pinned-session", expectedCommit: "a".repeat(40) }],
    [{ pullRequestNumber: 1 }, { sessionId: "training-pinned-session", expectedCommit: "a".repeat(40) }],
    [{}, { sessionId: "../outside", expectedCommit: "a".repeat(40) }]
  ];
  for (const [input, options] of cases) {
    const harness = sessionCreationPolicyHarness();
    harness.project.resolvePullRequestSource = async () => { assert.fail("Invalid internal options must precede PR resolution."); };
    const result = await harness.service.createSession(input, options);
    assert.equal(result.ok, false, JSON.stringify(options));
    assert.equal(harness.runtimeCreations, 0);
    assert.equal(harness.creationInputs.length, 0);
  }
  await withTemporaryRoot(async targetRoot => {
    const harness = sessionCreationPolicyHarness({ projectRuntimeRoot: projectRuntimeRoot(targetRoot) });
    const result = await harness.service.createSession({ sessionId: "untrusted-session", expectedCommit: "a".repeat(40) });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.sessionId, "session-1");
    assert.deepEqual(harness.creationInputs[0].sourceContext, { vibe64User: null });
  });
});

test("reserved creation refuses original durable session evidence before runtime writes", async () => {
  await withTemporaryRoot(async targetRoot => {
    const runtimeRoot = projectRuntimeRoot(targetRoot);
    const sessionId = "training-pinned-session";
    const harness = sessionCreationPolicyHarness({ projectRuntimeRoot: runtimeRoot });
    const store = createVibe64SessionStore({ projectContextRoot: targetRoot, projectRuntimeRoot: runtimeRoot });
    await store.createSession({ sessionId, runtimeKind: "genesis" });
    const result = await harness.service.createSession({}, { sessionId, expectedCommit: "a".repeat(40) });
    assert.equal(result.ok, false);
    assert.equal(result.code, "vibe64_session_creation_state_conflict");
    assert.equal((await store.readSession(sessionId)).sessionId, sessionId);
    assert.equal(harness.creationInputs.length, 0);
    assert.equal(harness.openSessions.length, 0);
  });
});

for (const reservedSessionId of [undefined, "training-reserved-session"]) {
  test(`post-creation setup and publication failures do not falsify a durable session (reserved=${reservedSessionId !== undefined})`, async () => {
    await withTemporaryRoot(async (targetRoot) => {
      let publicationCalls = 0;
      const expectedSessionId = reservedSessionId || "session-1";
      const actor = { username: "ada" };
      const harness = sessionCreationPolicyHarness({
        managed: true,
        async publishSessionChanged(sessionId) {
          assert.equal(sessionId, expectedSessionId);
          publicationCalls += 1;
          throw new Error("simulated realtime failure");
        },
        projectRuntimeRoot: projectRuntimeRoot(targetRoot),
        scope: "project",
        async startWorkspaceSetup({ session }) {
          assert.equal(session.sessionId, expectedSessionId);
          throw new Error("simulated setup start failure");
        }
      });

      const accepted = await harness.service.createSession({
        sessionId: "caller-supplied",
        vibe64User: actor
      }, { sessionId: reservedSessionId });

      assert.equal(accepted.ok, true);
      assert.equal(accepted.sessionId, expectedSessionId);
      assert.equal(accepted.creation.canCreate, false);
      assert.equal(publicationCalls, 1);
      assert.equal(harness.openSessions.length, 1);
      assert.equal(harness.creationInputs[0].sessionId, reservedSessionId);
      assert.equal(Object.hasOwn(harness.creationInputs[0], "sessionId"), reservedSessionId !== undefined);
      assertInitialPlanMetadata(harness.creationInputs[0].metadata, "ada");
      assert.deepEqual(harness.creationInputs[0].sourceContext, { vibe64User: actor });
      const rejected = await harness.service.createSession({}, { sessionId: "another-reserved-session" });
      assert.equal(rejected.ok, false);
      assert.equal(rejected.code, "vibe64_session_creation_limit");
      assert.equal(harness.creationInputs.length, 1);
    });
  });
}

test("new sessions publish running workspace preparation and its eventual result", async () => {
  const publications = [];
  const sessionCreationInputs = [];
  let finishSetup;
  const session = {
    sessionId: "session-1",
    status: "active",
    workspaceSetup: {
      status: "unconfigured"
    }
  };
  const runtime = {
    async createSession(input) {
      sessionCreationInputs.push(input);
      return session;
    },
    async getSession() {
      return { ...session };
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async listSessionSummaries() {
      return sessionCreationInputs.length > 0 ? [{ ...session }] : [];
    },
    store: { async listSessionsForRenewal() { return []; } }
  };
  const setupFinished = new Promise((resolve) => {
    finishSetup = () => {
      session.workspaceSetup = {
        currentLabel: "Install dependencies",
        status: "succeeded"
      };
      resolve(session.workspaceSetup);
    };
  });
  const service = createService({
    initializeModelRouting: async () => ({ ok: true }),
    project: {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); },
      async developmentDatabasePolicy({ openSessions = [] } = {}) {
        return developmentDatabasePolicy({
          managed: false,
          openSessions
        });
      },
      async runProjectSessionPolicyExclusive(operation) {
        return operation();
      }
    },
    async publishSessionChanged(...args) {
      publications.push(args);
    },
    terminals: {
      async resolveAssistantPurpose() { return { available: true, effectiveSelection: initialPlanSelection, connectionIdentity: "workspace-ai" }; },
      async requireAssistantSelectionAccess() {
        return { ok: true };
      }
    },
    setupRunner: {
      isRunning: () => true,
      start() {
        session.workspaceSetup = {
          currentLabel: "Install dependencies",
          status: "running"
        };
        return {
          completion: setupFinished,
          state: session.workspaceSetup
        };
      },
      wait: () => setupFinished
    }
  });

  const vibe64User = {
    gid: 1001,
    home: "/home/ada",
    uid: 1001,
    username: "ada"
  };
  const created = await service.createSession({
    originId: "tab:test",
    vibe64User
  });
  assert.equal(created.workspaceSetup.status, "running");
  assert.equal(sessionCreationInputs.length, 1);
  assertInitialPlanMetadata(sessionCreationInputs[0].metadata, "ada");
  assert.deepEqual(sessionCreationInputs[0].sourceContext, { vibe64User });
  assert.equal(publications[0][1].reason, "session-created");
  assert.equal(publications[0][1].session.workspaceSetup.status, "running");

  finishSetup();
  await setupFinished;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(publications[1][1].reason, "workspace-setup-completed");
  assert.equal(publications[1][1].session.workspaceSetup.status, "succeeded");
});

test("an applied starter prepares the session workspace once and publishes its progress", async () => {
  let running = false;
  let status = "unconfigured";
  const starts = [];
  const waits = [];
  const publications = [];
  let finishSetup;
  const completion = new Promise((resolve) => { finishSetup = resolve; });
  const session = () => ({ sessionId: "session-1", status: "active", workspaceSetup: { status } });
  const service = createService({
    project: { async createRuntime() { return { async getSession() { return session(); }, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } }; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    publishSessionChanged: async (...args) => { publications.push(args); },
    terminals: {},
    setupRunner: {
      isRunning: () => running,
      async start(input) {
        starts.push(input.session.sessionId);
        waits.push(input.waitMs);
        status = "running";
        return { completion, state: { status } };
      },
      wait: () => null
    }
  });

  await service.prepareStarterWorkspace("session-1");
  assert.deepEqual(starts, ["session-1"]);
  // The new session's first AI turn holds it briefly; preparation waits its turn.
  assert.ok(waits[0] >= 30_000, "starter preparation waits for a busy session instead of giving up");
  assert.equal(publications[0][1].reason, "session-starter-applied");
  assert.equal(publications[1][0], "session-1");
  assert.equal(publications[1][1].reason, "workspace-setup-started");
  assert.equal(publications[1][1].session.workspaceSetup.status, "running");
  status = "succeeded";
  finishSetup({ status });
  await completion;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(publications[2][1].reason, "workspace-setup-completed");

  running = true;
  await service.prepareStarterWorkspace("session-1");
  assert.equal(starts.length, 1, "a running preparation is not started twice");
});

// The starter's files are unsaved session work. Without this change, repository
// status kept the pre-starter "All work is saved" inspection, so the session
// looked empty to Save and Archive until something unrelated re-inspected it.
test("an applied starter announces new unsaved session work before and without preparation", async () => {
  const publications = [];
  const service = createService({
    project: { async createRuntime() {
      return { async getSession() { return { sessionId: "session-1", status: "active", workspaceSetup: {} }; }, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } };
    }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    publishSessionChanged: async (...args) => { publications.push(args); },
    terminals: {},
    setupRunner: { isRunning: () => true, async start() { throw new Error("not started"); }, wait: () => null }
  });

  await service.prepareStarterWorkspace("session-1");
  assert.deepEqual(publications.map(([sessionId, change]) => [sessionId, change.reason]), [
    ["session-1", "session-starter-applied"]
  ]);
});

test("workspace preparation explicitly reruns succeeded recipes and retains retry admission", async () => {
  let admissionBlocked = false;
  let status = "succeeded";
  let startCount = 0;
  const retryValues = [];
  const session = () => ({
    sessionId: "session-1",
    status: "active",
    workspaceSetup: { status }
  });
  const runtime = {
    async getSession() {
      return session();
    },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    store: { async listSessionConversations() { return []; } }
  };
  const service = createService({
    project: {
      async createRuntime() {
        return runtime;
      },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    terminals: {},
    setupRunner: {
      isRunning: () => false,
      async start(input) {
        startCount += 1;
        retryValues.push(input.retry);
        if (admissionBlocked) {
          return {
            code: "vibe64_agent_write_mode_busy",
            error: "Another assistant operation is starting. Try again in a moment.",
            ok: false,
            retryable: true
          };
        }
        status = "running";
        return {
          completion: null,
          state: { status }
        };
      },
      wait: () => null
    }
  });

  const repeated = await service.retryWorkspaceSetup("session-1", {});
  assert.equal(repeated.ok, true);
  assert.equal(repeated.workspaceSetup.status, "running");
  assert.equal(startCount, 1);
  assert.deepEqual(retryValues, [true]);

  status = "unconfigured";
  const newlyConfigured = await service.retryWorkspaceSetup("session-1", {});
  assert.equal(newlyConfigured.ok, true);
  assert.equal(newlyConfigured.workspaceSetup.status, "running");
  assert.equal(startCount, 2);
  assert.deepEqual(retryValues, [true, true]);

  status = "failed";
  const retried = await service.retryWorkspaceSetup("session-1", {});
  assert.equal(retried.ok, true);
  assert.equal(retried.workspaceSetup.status, "running");
  assert.equal(startCount, 3);
  assert.deepEqual(retryValues, [true, true, true]);

  status = "required";
  const required = await service.retryWorkspaceSetup("session-1", {});
  assert.equal(required.ok, true);
  assert.equal(required.workspaceSetup.status, "running");
  assert.equal(startCount, 4);
  assert.deepEqual(retryValues, [true, true, true, true]);

  status = "failed";
  admissionBlocked = true;
  const blocked = await service.retryWorkspaceSetup("session-1", {});
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, "vibe64_agent_write_mode_busy");
  assert.equal(blocked.retryable, true);
  assert.equal(status, "failed");
  assert.equal(startCount, 5);

  status = "succeeded";
  const changedButBusy = await service.retryWorkspaceSetup("session-1", {});
  assert.equal(changedButBusy.code, "vibe64_agent_write_mode_busy");
  assert.equal(status, "succeeded", "current preparation still uses the original admission guard");
  assert.equal(startCount, 6);

  admissionBlocked = false;
  const changed = await service.retryWorkspaceSetup("session-1", {});
  assert.equal(changed.ok, true);
  assert.equal(changed.workspaceSetup.status, "running");
  assert.equal(startCount, 7);
  assert.equal(retryValues.at(-1), true);

  status = "running";
  const unconfirmed = await service.retryWorkspaceSetup("session-1", {});
  assert.equal(unconfirmed.code, "vibe64_workspace_setup_retry_not_available");
  assert.equal(startCount, 7, "running preparation does not authorize another run");

  status = "succeeded";
  const terminalCalls = [];
  const terminalOwned = createService({
    project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    terminals: {
      async prepareWorkspaceSetup(id, options) {
        terminalCalls.push(["prepare", id, options.retry]);
        assert.equal(options.runtime, runtime);
        status = "running";
        return { completion: null, state: { status } };
      }
    }
  });
  assert.equal((await terminalOwned.retryWorkspaceSetup("session-1", {})).ok, true);
  assert.deepEqual(terminalCalls, [["prepare", "session-1", true]]);
});


test("integration continuation action forwards only request identity and authenticated actor", async () => runWithProjectRequestContext({ slug: "unit_project" }, async () => {
  const runtime = {};
  const calls = [];
  const events = [];
  const sessions = createService({
    project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    terminals: { async resumeIntegrationContinuation(...args) {
      calls.push(args);
      return { ok: true, integrationSetup: { outcome: "completed", continuation: { status: "accepted" } } };
    } },
    publishSessionChanged: async (...args) => events.push(args)
  });
  const action = createSessionActions({ sessions: withMainChatOperations(sessions) }).map(underActionPolicy).find((entry) => entry.id === ACTION_RESUME_INTEGRATION_SETUP);
  const actor = { username: "member" };
  const result = await action.execute({
    sessionId: "session-1", turnId: "000001", requestId: "a".repeat(64),
    vibe64User: { username: "owner" }, message: "Untrusted text", threadId: "untrusted-thread"
  }, { requestMeta: { request: { params: { slug: "unit_project" }, vibe64User: actor } } });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), ["session-1", { turnId: "000001", requestId: "a".repeat(64) }]);
  assert.equal(calls[0][2].runtime, runtime);
  assert.equal(calls[0][2].vibe64User, actor);
  assert.equal(typeof calls[0][2].readIntegrationConfiguration, "function");
  assert.deepEqual(events, [["session-1", { reason: "integration-setup-completed", session: null }]]);
}));

// Continue in chat after an integration setup waits for the session's workspace setup before it sends the
// continuation, which can outlast the hosted edge's minute.
test("an integration continuation answers within its held window while the workspace setup runs, and its repeat joins it",
  async () => runWithProjectRequestContext({ slug: "unit_project" }, async () => {
    const runtime = {};
    const calls = [];
    const setup = Promise.withResolvers();
    const sessions = createService({
      project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
      answerMs: HELD_MS,
      setupRunner: { isRunning: () => true, wait: () => setup.promise },
      terminals: { async resumeIntegrationContinuation(...args) {
        calls.push(args.slice(0, 2));
        return { ok: true, integrationSetup: { outcome: "completed", continuation: { status: "accepted" } } };
      } },
      publishSessionChanged: async () => {}
    });
    const input = { turnId: "000001", requestId: "c".repeat(64) };
    const first = await answeredWithin(sessions.resumeIntegrationContinuation("session-1", input), ANSWER_MS,
      "The continuation waited for the workspace setup");
    assert.deepEqual(first, { ok: true, resuming: true, sessionId: "session-1", turnId: "000001", waitingFor: "workspace-setup" });
    const repeated = sessions.resumeIntegrationContinuation("session-1", input);
    setup.resolve();
    const resumed = await answeredWithin(repeated, ANSWER_MS, "The repeat waited past the continuation");
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.integrationSetup.continuation.status, "accepted");
    assert.deepEqual(calls, [["session-1", input]], "the repeat joined the running continuation");
  }));

test("zap context reaches terminals' zap with the session, its operation id and the caller's runtime and user", async () => runWithProjectRequestContext({ slug: "unit_project" }, async () => {
  const runtime = {};
  const calls = [];
  const sessions = createService({
    project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    terminals: { async zapAgentConversation(...args) { calls.push(args); return { ok: true, zapped: false }; } }
  });
  const action = createSessionActions({ sessions: withMainChatOperations(sessions) }).map(underActionPolicy)
    .find((entry) => entry.id === ACTION_ZAP_SESSION_CONVERSATION);
  assert.equal(action.extensions.assistant.exclude, true, "people zap; no assistant tool does");
  const actor = { username: "member" };
  const result = await action.execute({ sessionId: "session-1", operationId: "zap-1", vibe64User: { username: "owner" } },
    { requestMeta: { request: { params: { slug: "unit_project" }, vibe64User: actor } } });
  assert.deepEqual(result, { ok: true, zapped: false });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 2), ["session-1", { operationId: "zap-1" }]);
  assert.equal(calls[0][2].runtime, runtime);
  assert.equal(calls[0][2].vibe64User, actor);
  for (const input of [{ sessionId: "session-1" }, { sessionId: "session-1", operationId: "" }, { sessionId: "session-1", operationId: "z".repeat(201) }]) {
    assert.ok(action.input.schema.create(input).errors.operationId, JSON.stringify(input));
  }
}));

// The dialog posts its operation id with the browser tab's origin, as every session command does
// (vibe64RealtimeOriginPayload): the route takes that body, and the action the origin with it.
test("the zap route accepts the dialog's body: its operation id and the tab's origin", () => {
  const body = { operationId: "zap-1", originId: "tab-7" };
  assert.deepEqual(sessionConversationZapInputValidator.schema.create(body).errors, {});
  const action = createSessionActions({ sessions: withMainChatOperations({}) }).find((definition) => definition.id === ACTION_ZAP_SESSION_CONVERSATION);
  assert.deepEqual(action.input.schema.create({ ...body, sessionId: "session-1" }).errors, {});
});

test("zap context refuses a caller without project access before zapping", async () => {
  let zaps = 0;
  const sessions = createService({
    project: { async createRuntimeWithoutSource() { return {}; } },
    terminals: { async zapAgentConversation() { zaps += 1; return { ok: true, zapped: true }; } }
  });
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  actions.register({ contributorId: "sessions", domain: "sessions", actions: createSessionActions({ sessions: withMainChatOperations(sessions) })
    .filter((entry) => entry.id === ACTION_ZAP_SESSION_CONVERSATION) });
  registerVibe64ActionContext(actions, { resolveUser: async () => ({ username: "outsider", role: "member" }),
    async authorizeProject() { throw Object.assign(new Error("No access to this project."), { statusCode: 403 }); } });
  await assert.rejects(actions.execute({ actionId: ACTION_ZAP_SESSION_CONVERSATION, input: { sessionId: "session-1", operationId: "zap-1" },
    context: { channel: "api", surface: "app", requestMeta: { request: { params: { slug: "unit_project" } } } } }), { statusCode: 403 });
  assert.equal(zaps, 0);
});

test("integration setup skip needs no AI access and still validates the saved request", async () => runWithProjectRequestContext({ slug: "unit_project" }, async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const store = createVibe64SessionStore({ projectContextRoot: targetRoot, projectRuntimeRoot: projectRuntimeRoot(targetRoot) });
    await store.createSession({ runtimeKind: "genesis", sessionId: "skip-request" });
    await store.writeConversationUserMessage("skip-request", { text: "Configure mail" });
    const turn = await store.writeConversationAssistantMessage("skip-request", {
      text: 'Configure mail.\n\n```vibe64-integration\n{"integrationId":"mail"}\n```'
    });
    const events = [];
    const runtime = { store, async getSession(sessionId) { return { sessionId, status: "active" }; }, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); } };
    const sessions = createService({
      project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
      terminals: { async requireAssistantAccess() { throw new Error("AI is unavailable."); } },
      publishSessionChanged: async (...args) => events.push(args)
    });
    const action = createSessionActions({ sessions: withMainChatOperations(sessions) }).map(underActionPolicy).find((entry) => entry.id === ACTION_SKIP_INTEGRATION_SETUP);
    const input = { sessionId: "skip-request", turnId: turn.turnId, requestId: turn.integrationSetup.requestId,
      vibe64User: { username: "owner" } };
    const context = { requestMeta: { request: { params: { slug: "unit_project" }, vibe64User: { username: "member", role: "member" } } } };
    const denied = await action.execute({ ...input, requestId: "f".repeat(64) }, context);
    assert.equal(denied.ok, false);
    assert.equal(denied.code, "vibe64_integration_setup_request_changed");
    assert.equal((await store.readConversationLog("skip-request"))[0].integrationSetup.outcome, "pending");
    assert.equal(events.length, 0);
    const accepted = await action.execute(input, context);
    assert.equal(accepted.ok, true);
    assert.equal(accepted.integrationSetup.outcome, "skipped");
    assert.equal(events[0][0], "skip-request");
    assert.equal(events[0][1].reason, "integration-setup-skipped");
    assert.equal((await store.readConversationLog("skip-request")).length, 1);
  });
}));

test("PR session creation binds only the server-resolved source and exact head commit", async () => {
  await withTemporaryRoot(async (targetRoot) => {
    const harness = sessionCreationPolicyHarness({ projectRuntimeRoot: projectRuntimeRoot(targetRoot) });
    const source = { number: 42, title: "Improve search", body: "GitHub description", headRepository: "alice/project",
      baseRepository: "example/project", baseBranch: "main", headBranch: "feature/search", headCommit: "a".repeat(40) };
    let requested;
    harness.project.resolvePullRequestSource = async (input) => { requested = input.number; return source; };
    const result = await harness.service.createSession({ pullRequestNumber: 42, headBranch: "main", github_pull_request: "untrusted" });
    assert.equal(result.ok, true, result.error);
    assert.equal(requested, 42);
    assert.deepEqual(JSON.parse(harness.creationInputs[0].metadata.github_pull_request), source);
    assert.equal(harness.creationInputs[0].sourceContext.expectedCommit, source.headCommit);
  });
});

// A saved Junior chat with its own passes after a plan.
const juniorRouting = () => JSON.stringify({ mode: "junior", autoSave: true });
const ownerUser = { role: "owner", username: "owner" };
function selectionHarness(metadata = {}) {
  const lock = agentWriteLockHarness();
  const current = { agentId: "build", catalogRevision: `sha256:${"a".repeat(64)}`, engineId: "opencode",
    modelId: "big-pickle", modelProviderId: "opencode", schema: "vibe64.assistant-selection.v1", variantId: "" };
  const session = { sessionId: "session-1", projectSlug: "project-a", status: "active", metadata: {
    assistant_selection: JSON.stringify(current), assistant_routing: juniorRouting(), ...metadata } };
  const runtime = { async getSession() { return session; }, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }, store: { ...lock.store,
    async writeMetadataValue(_id, name, value) { session.metadata[name] = value; } } };
  const service = createService({ project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } }, terminals: {} });
  const update = (assistantRouting) => service.updateAssistantSelection(session.sessionId, { assistantRouting, vibe64User: ownerUser });
  return { session, current, update };
}

test("chat mode changes save for the next message without changing the main AI", async () => {
  const { session, current, update } = selectionHarness();
  const changed = await update({ mode: "senior" });
  assert.equal(changed.ok, true, JSON.stringify(changed));
  assert.deepEqual(JSON.parse(session.metadata.assistant_routing), { mode: "senior", autoSave: true, workInParallel: true, fullTestSuite: true });
  assert.deepEqual(JSON.parse(session.metadata.assistant_selection), current);
  // A mode change that omits a choice keeps the chat's own; the passes save in Master pass order.
  await update({ mode: "auto", autoSave: false });
  await update({ mode: "senior" });
  assert.deepEqual(JSON.parse(session.metadata.assistant_routing),
    { mode: "senior", autoSave: false, workInParallel: true, fullTestSuite: true });
});

test("a chat has no passes after a plan: the server refuses afterPlan or afterPlanDeep, naming the fix, and saves nothing", async () => {
  const { session, update } = selectionHarness();
  const saved = session.metadata.assistant_routing;
  for (const retired of [{ afterPlan: ["review", "security-pass"] }, { afterPlanDeep: [] }]) {
    const refused = await update({ mode: "auto", ...retired });
    assert.equal(refused.ok, false, JSON.stringify(retired));
    assert.equal(refused.code, "vibe64_assistant_after_plan_retired", JSON.stringify(refused));
    assert.match(JSON.stringify(refused), /one automatic step is its Review and Deslop/u);
    assert.equal(session.metadata.assistant_routing, saved, "nothing is saved");
  }
  assert.equal((await update({ mode: "auto" })).ok, true);
  assert.equal(JSON.parse(session.metadata.assistant_routing).afterPlan, undefined);
});

test("a team member can't change main chat's mode or model outside their lesson", async () => {
  const lock = agentWriteLockHarness();
  const session = { sessionId: "session-1", projectSlug: "project-a", status: "active", metadata: {
    assistant_routing: juniorRouting(),
    assistant_selection: JSON.stringify({ schema: "vibe64.assistant-selection.v1", engineId: "codex", agentId: "codex",
      modelProviderId: "openai", modelId: "gpt-6-astra", variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` }) } };
  let runtimes = 0;
  const runtime = { async getSession() { return session; }, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }, store: { ...lock.store,
    async writeMetadataValue(_id, name, value) { session.metadata[name] = value; } } };
  const service = createService({ project: { async createRuntime() { runtimes += 1; return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } }, terminals: {
    async readAgentGoal() { return { status: "available", goal: null }; } } });
  const member = { role: "member", username: "member" };
  for (const input of [{ assistantRouting: { mode: "senior" } }, { assistantRouting: { mode: "auto" } },
    { assistantSelection: { modelId: "gpt-5.6-codex" } }]) {
    const refused = await service.updateAssistantSelection(session.sessionId, { ...input, vibe64User: member });
    assert.equal(refused.ok, false);
    assert.equal(refused.code, "vibe64_main_chat_settings_owner_only");
  }
  assert.equal(runtimes, 0);
  assert.equal(session.metadata.assistant_routing, juniorRouting());
  const practice = await runWithPracticeProjectContext("test", { vibe64User: member },
    () => service.updateAssistantSelection(session.sessionId, { assistantRouting: { mode: "senior" }, vibe64User: member }));
  assert.equal(practice.ok, true, JSON.stringify(practice));
  assert.deepEqual(JSON.parse(session.metadata.assistant_routing), { mode: "senior", autoSave: true, workInParallel: true, fullTestSuite: true });
});

test("Auto preferences can be saved without changing an unfinished goal when observation is unavailable", async () => {
  const lock = agentWriteLockHarness();
  const initialRouting = juniorRouting();
  const session = { sessionId: "session-1", projectSlug: "project-a", status: "active", metadata: {
    assistant_routing: initialRouting,
    assistant_selection: JSON.stringify({ schema: "vibe64.assistant-selection.v1", engineId: "codex", agentId: "codex",
      modelProviderId: "openai", modelId: "gpt-6-astra", variantId: "", catalogRevision: `sha256:${"a".repeat(64)}` })
  } };
  const runtime = { async getSession() { return session; }, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }, store: { ...lock.store,
    async writeMetadataValue(_id, name, value) { session.metadata[name] = value; } } };
  let observed = { status: "unavailable", goal: null };
  const service = createService({ project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } },
    terminals: {
      async readAgentGoal() { return observed; },
      async resolveAssistantPurpose() { return { available: true, seniorJuniorPair: { senior: {
        effectiveSelection: JSON.parse(session.metadata.assistant_selection) } } }; },
      async requireAssistantSelectionAccess() {},
      async applyGoalSelection() { return "unobserved"; }
    } });
  const input = { assistantRouting: { mode: "auto" }, vibe64User: { role: "owner", username: "owner" } };
  for (const status of ["active", "paused", "blocked", "budgetLimited", "usageLimited"]) {
    session.metadata.assistant_routing_goal = JSON.stringify({ status, mode: "junior" });
    const saved = await service.updateAssistantSelection(session.sessionId, input);
    assert.equal(saved.ok, true, `${status}: ${JSON.stringify(saved)}`);
    assert.equal(JSON.parse(session.metadata.assistant_routing).mode, "auto");
    assert.deepEqual(JSON.parse(session.metadata.assistant_routing_goal), { status, mode: "junior" });
  }
  observed = { status: "available", goal: null };
  const cleared = await service.updateAssistantSelection(session.sessionId, input);
  assert.equal(cleared.ok, true, JSON.stringify(cleared));
  assert.equal(JSON.parse(session.metadata.assistant_routing).mode, "auto");
});

test("named chat modes rebind only an unfinished goal, through authorized access", async () => {
  for (const mode of ["senior", "junior", "auto"]) {
    for (const failure of ["", "unavailable", "access", "no-goal"]) {
      const lock = agentWriteLockHarness();
      const operations = [];
      const actor = { role: "owner", username: "owner" };
      const current = { agentId: "codex", catalogRevision: `sha256:${"a".repeat(64)}`, engineId: "codex",
        modelId: "gpt-6-astra", modelProviderId: "openai", schema: "vibe64.assistant-selection.v1", variantId: "high" };
      const next = { ...current, engineId: "claude", agentId: "claude", modelProviderId: "deepseek", modelId: "deepseek-flash" };
      const session = { sessionId: "session-1", projectSlug: "project-a", status: "active", metadata: {
        assistant_selection: JSON.stringify(current),
        assistant_routing: JSON.stringify({ mode: "custom", ...defaultSteps, override: current }),
        ...(failure === "no-goal" ? {} : { assistant_routing_goal: JSON.stringify({ status: "active" }) })
      } };
      const original = { ...session.metadata };
      const runtime = { async getSession() { return session; }, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }, store: { ...lock.store,
        async writeMetadataValue(_id, name, value) { operations.push("write"); session.metadata[name] = value; }
      } };
      const service = createService({ project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } }, terminals: {
        async resolveAssistantPurpose(input, options) {
          assert.deepEqual(input, { purpose: mode, reviewEnabled: mode === "auto" });
          assert.equal(options.vibe64User, actor);
          operations.push("resolve");
          const destination = { effectiveSelection: next, connectionIdentity: "connection-1" };
          return { available: failure !== "unavailable", message: "Choose a model in AI setup.", reasonCode: "unconfigured",
            ...destination, seniorJuniorPair: { senior: destination } };
        },
        async requireAssistantSelectionAccess(selection, options) {
          assert.deepEqual(selection, next);
          assert.equal(options.expectedConnectionIdentity, "connection-1");
          operations.push("access");
          if (failure === "access") throw new Error("Destination access was revoked.");
        },
        async readAgentGoal() { return { status: "unavailable" }; },
        async applyGoalSelection(id, selection) {
          assert.equal(id, session.sessionId); assert.deepEqual(selection, next); operations.push("future");
        }
      } });
      const result = await service.updateAssistantSelection(session.sessionId, {
        assistantRouting: { mode, review: mode === "auto" }, vibe64User: actor
      });
      if (["unavailable", "access"].includes(failure)) {
        assert.equal(result.ok, false, `${mode}: ${failure}`);
        assert.deepEqual(session.metadata, original);
        continue;
      }
      assert.equal(result.ok, true, `${mode}/${failure}: ${JSON.stringify(result)}`);
      assert.equal(session.metadata.assistant_selection, original.assistant_selection);
      assert.deepEqual(JSON.parse(session.metadata.assistant_routing), { mode, ...defaultSteps });
      assert.deepEqual(operations, failure === "no-goal" ? ["write"] : ["resolve", "access", "future", "write"]);
    }
  }
});


test("a chat mode change sees the live session's unfinished goal once, like a model change", async () => {
  const lock = agentWriteLockHarness();
  const operations = [];
  const current = { agentId: "codex", catalogRevision: `sha256:${"a".repeat(64)}`, engineId: "codex",
    modelId: "gpt-6-astra", modelProviderId: "openai", schema: "vibe64.assistant-selection.v1", variantId: "high" };
  const next = { ...current, modelId: "gpt-6-nova" };
  const session = { sessionId: "session-1", projectSlug: "project-a", status: "active", metadata: {
    assistant_selection: JSON.stringify(current),
    assistant_routing: JSON.stringify({ mode: "custom", ...defaultSteps, override: current })
  } };
  const runtime = { async getSession() { return session; }, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }, store: { ...lock.store,
    async writeMetadataValue(_id, name, value) { operations.push("write"); session.metadata[name] = value; } } };
  const service = createService({ project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } }, terminals: {
    async agentSessionState() { operations.push("state"); return { turn: { active: false }, goal: { status: "active" } }; },
    async readAgentGoal() { operations.push("goal"); return { status: "unavailable" }; },
    async resolveAssistantPurpose() { operations.push("resolve"); return { available: true, effectiveSelection: next, connectionIdentity: "c" }; },
    async requireAssistantSelectionAccess() { operations.push("access"); },
    async applyGoalSelection(_id, selection) { assert.deepEqual(selection, next); operations.push("future"); }
  } });
  const result = await service.updateAssistantSelection(session.sessionId, {
    assistantRouting: { mode: "senior" }, vibe64User: { role: "owner", username: "owner" }
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(session.metadata.assistant_selection, JSON.stringify(current));
  assert.deepEqual(operations, ["state", "goal", "resolve", "access", "future", "write"]);
});

test("a routed send reports its sub-phase timing once", async () => {
  const session = { sessionId: "session-1", status: "active", metadata: {} };
  const runtime = { stateRoot: "/unused-timing-fixture", store: { async readMetadataValue(_id, name) { return session.metadata[name]; } } };
  const events = [];
  const routing = createAssistantRouting({ agent: {}, logger: silentLogger, prepareSelection: async () => {},
    exclusive: async (_id, options, operation) => operation({ ...options, runtime, session }),
    publish: async () => {}, onTiming: event => events.push(event),
    dispatch: async () => ({ ok: true, delivered: true, messageId: "timed" }) });
  assert.equal((await routing.send(session.sessionId, { messageId: "timed", message: "Hello" }, {})).delivered, true);
  assert.equal(events.length, 1);
  assert.equal(events[0].messageId, "timed");
  assert.deepEqual(Object.keys(events[0].stages), ["lock-acquired", "dispatch-called", "dispatched"]);
  assert.equal(Number.isFinite(events[0].elapsedMs), true);
});

test("credit exhaustion permits an authorized assistant change without replaying uncertain delivery", async () => {
  for (const status of ["routing", "sending", "uncertain", "review_pending", "review_sending", "review_uncertain",
    "planning_pending", "planning_sending", "planning_uncertain", "implementation_pending", "implementation_sending", "implementation_uncertain", "sent"]) {
    for (const failure of ["", "helper-cleanup", "access-changed", "native-started", "request-changed"]) {
      const lock = agentWriteLockHarness();
      const current = { schema: "vibe64.assistant-selection.v1", engineId: "claude", agentId: "claude", modelProviderId: "anthropic",
        modelId: "opus", variantId: "medium", catalogRevision: `sha256:${"a".repeat(64)}` };
      const next = { ...current, engineId: "codex", agentId: "codex", modelProviderId: "openai", modelId: "gpt-6-astra" };
      const delivery = status === "sent" ? "accepted" : status.split("_").at(-1);
      const original = { schemaVersion: 8, status: "working", delivery, workflow: true,
        stage: status.startsWith("review") ? "review" : status.startsWith("planning") ? "planning" : "implementation",
        messageId: "original-request", attemptedMessageId: "original-continuation", threadId: "original-thread",
        deliverySelection: current, review: true, resolvedMode: "junior", error: "Claude has no active turn for this message.",
        ...(failure === "helper-cleanup" ? { helper: { conversationId: "retained-helper", scope: {} } } : {}) };
      const session = { sessionId: "session-1", projectSlug: "project-a", status: "active", metadata: {
        assistant_selection: JSON.stringify(current), assistant_routing_request: JSON.stringify(original) } };
      const runtime = { stateRoot: "/unused-selection-fixture", async getSession() { return session; }, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }, store: { ...lock.store,
        async readMetadataValue(_id, name) { return session.metadata[name]; },
        async writeMetadataValue(_id, name, value) { session.metadata[name] = value; } } };
      const routing = createAssistantRouting({ agent: { async deleteEphemeralConversation() { return { ok: false }; } }, logger: silentLogger,
        prepareSelection: async () => {},
        exclusive: async (_id, options, operation) => {
          const result = await runtime.store.runSessionExclusive(session.sessionId, "routing", () => operation({ ...options, runtime, session }));
          assert.equal(result.acquired, true, "routing cancellation cannot nest the selection lock");
          return result.value;
        }, publish: async () => {}, dispatch: () => assert.fail("selection cannot resend work") });
      let accesses = 0;
      let cancelled = false;
      let prepared = false;
      const service = createService({ project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } }, terminals: {
        async resolveAssistantSelection() { return next; },
        async requireAssistantSelectionAccess() {
          if (++accesses === 2 && failure === "access-changed") throw new Error("Destination access was revoked.");
        },
        async agentSessionState() { return { turn: { active: cancelled && failure === "native-started" } }; },
        async cancelAssistantRoutingForSelection(id, messageId, options) {
          if (failure === "request-changed") session.metadata.assistant_routing_request = JSON.stringify({ ...original, messageId: "newer-request" });
          await routing.cancel(id, options, { waitForCleanup: true, expectedMessageId: messageId });
          cancelled = true;
        },
        async applyGoalSelection() { return "none"; },
        async prepareRoutingSelection() { prepared = true; }
      } });
      const result = await service.updateAssistantSelection(session.sessionId, { assistantSelection: next, vibe64User: { role: "owner", username: "owner" } });
      const retained = JSON.parse(session.metadata.assistant_routing_request);
      assert.equal(retained.attemptedMessageId, original.attemptedMessageId);
      assert.equal(retained.threadId, original.threadId);
      if (failure === "native-started") {
        assert.equal(result.ok, true, `${status}: ${JSON.stringify(result)}`);
        assert.deepEqual(JSON.parse(session.metadata.assistant_selection), current, "the newly started turn retains its settings");
        assert.deepEqual(JSON.parse(session.metadata.assistant_routing).override, next);
        assert.equal(prepared, false);
        assert.equal(retained.stopped, true);
        assert.equal(retained.delivery, original.delivery);
      } else if (failure) {
        assert.equal(result.ok, false, `${status}: ${failure}`);
        assert.deepEqual(JSON.parse(session.metadata.assistant_selection), current);
        assert.equal(prepared, false);
        if (failure === "helper-cleanup") assert.equal(retained.helper.conversationId, "retained-helper");
        if (failure === "request-changed") assert.equal(retained.messageId, "newer-request");
      } else {
        assert.equal(result.ok, true, `${status}: ${JSON.stringify(result)}`);
        assert.deepEqual(JSON.parse(session.metadata.assistant_selection), next);
        assert.equal(retained.stopped, true);
        assert.equal(retained.review, original.review, "Stopping preserves the saved preference; stopped custody forbids automatic follow-up.");
        assert.equal(retained.delivery, original.delivery, "Selection never invents a new delivery result.");
        assert.equal(prepared, true);
        assert.equal(accesses, 2);
        if (status.endsWith("uncertain")) assert.equal(retained.delivery, "uncertain");
      }
    }
  }
});

test("ordinary creation cannot be switched into learning by browser purpose, scope or reserved identity input", async () => {
  await withTemporaryRoot(async root => {
    const f = sessionCreationPolicyHarness({ projectRuntimeRoot: projectRuntimeRoot(root) });
    const result = await f.service.createSession({ purpose: "learning", learningScope: { learnerId: "42" },
      sessionId: "browser-learning", metadata: { learning_session: "forged" } });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.sessionId, "session-1");
    assert.equal(Object.hasOwn(result, "purpose"), false);
    assert.equal(Object.hasOwn(f.creationInputs[0].metadata, "learning_session"), false);
    assert.deepEqual(f.creationInputs[0].sourceContext, { vibe64User: null });
    assert.equal(result.creation.canCreate, true);
  });
});


test("working notifications take the trusted project over extra payload or a conflicting session view", async () => {
  const published = [];
  const publish = createSessionChangedPublisher({ events: { async publish(event) { if (event.type === "entity.changed") published.push(event); } } });
  await publish("working-one", { payload: { projectSlug: "working-project" } });
  await runWithProjectRequestContext({ slug: "trusted-working" }, () => publish("working-two", {
    session: { projectSlug: "conflicting-project" }, payload: { projectSlug: "forged-project" }
  }));
  assert.deepEqual(published.map(event => event.realtime.payload), [
    { sessionId: "working-one", projectSlug: "working-project" },
    { sessionId: "working-two", projectSlug: "trusted-working" }
  ]);
});


test("ordinary Working Send retains its original message input and carries only project browser authority", async () => {
  const calls = [];
  const actor = { uid: "42", username: "ada", role: "member" };
  const definition = createSessionActions({ sessions: withMainChatOperations({ sendAgentMessage(...args) { calls.push(args); return { ok: true }; } }) }).map(underActionPolicy)
    .find(value => value.id === ACTION_SEND_AGENT_MESSAGE);
  const input = { projectSlug: "working-project", sessionId: "working-session", message: "My original Working words", messageId: "work-request" };
  await definition.execute(input, { actor: { id: actor.uid }, vibe64Action: { user: actor,
    project: { slug: input.projectSlug, targetRoot: "/already-authorized/working-project" } } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 3);
  assert.equal(calls[0][0], input.sessionId);
  assert.deepEqual(calls[0][1], { message: input.message, messageId: input.messageId, vibe64User: actor });
  // Since 6787f569 ordinary sends carry the admitted project's Main authority;
  // they never gain a Learning attempt or teaching authority.
  const { requestContext, ...authority } = calls[0][2].browserAuthority;
  assert.deepEqual(Object.keys(calls[0][2]), ["browserAuthority"]);
  assert.deepEqual(authority, { sessionId: input.sessionId, projectSlug: input.projectSlug, actorId: actor.uid });
  assert.equal(requestContext.channel, "internal");
  assert.equal(requestContext.vibe64Action, undefined);
  for (const key of ["browserAuthority", "teachingAuthority", "requestContext"]) {
    assert.equal(definition.input.schema.patch({ ...input, [key]: {} }).errors[key].code, "FIELD_NOT_ALLOWED", key);
  }
});

test("source-bearing Learning creation retains the original source context, policy limits, setup entry and publication", async () => {
  const path = await import("node:path");
  await withTemporaryRoot(async root => {
    const actor = { uid: 42, username: "learner", role: "member" };
    const scope = { learnerId: "42", attemptId: "12345678-1234-4234-8234-123456789abc", noExercise: false,
      pin: { course: { courseId: "intro-course", release: "0.1.0" }, topic: { schemaVersion: 1, topicId: "intro-topic", release: "0.1.0",
        repository: "example/learn-intro", commit: "a".repeat(40), topicHash: "b".repeat(64) }, lesson: { code: "INTRO-01", hash: "c".repeat(64) } } };
    const setup = [];
    const publications = [];
    const teacher = { ...initialPlanSelection, engineId: "claude", agentId: "claude", modelProviderId: "anthropic", modelId: "opus" };
    const f = sessionCreationPolicyHarness({ projectRuntimeRoot: projectRuntimeRoot(root),
      resolveAssistantPurpose: async (input, options) => {
        assert.deepEqual(input, { purpose: "junior" });
        assert.deepEqual(options.vibe64User, { role: "owner" }, "a member's lesson chat starts on the owner's main AI");
        return { available: true, effectiveSelection: teacher, connectionIdentity: "learning-account" };
      },
      requireAssistantSelectionAccess: () => assert.fail("A member's main chat never runs on their own access"),
      startWorkspaceSetup: input => { setup.push(input); return { completion: null }; },
      publishSessionChanged: async (id, value) => publications.push({ id, value }) });
    // Preserve this ORIGINAL Sessions policy fixture; immutable persisted
    // Runtime/Store binding and actual Git clones are proved by the learner case.
    f.runtime.learningScope = scope;
    const result = await runWithProjectRequestContext({ learningScope: scope, vibe64User: actor },
      () => f.service.createSession({}, { sessionId: `training-${scope.attemptId}`, expectedCommit: "d".repeat(40) }));
    assert.equal(result.ok, true, result.error);
    assert.equal(f.creationInputs.length, 1);
    assert.deepEqual(f.creationInputs[0].sourceContext, { expectedCommit: "d".repeat(40), vibe64User: actor });
    assert.equal(f.creationInputs[0].metadata.created_by, actor.username);
    // A lesson runs no pass after a plan and never saves by itself.
    assert.deepEqual(JSON.parse(f.creationInputs[0].metadata.assistant_routing),
      { mode: "junior", autoSave: false, workInParallel: true, fullTestSuite: true });
    assert.deepEqual(vibe64AssistantSelectionFromMetadata(f.creationInputs[0].metadata), teacher);
    assert.equal(setup.length, 1);
    assert.equal(setup[0].runtime, f.runtime);
    assert.equal(setup[0].session.sessionId, `training-${scope.attemptId}`);
    assert.equal(result.creation.canCreate, true);
    assert.deepEqual(result.limits, { maxOpenSessions: 3, openSessionCount: 1 });
    assert.equal(publications.length, 1);
    assert.equal(publications[0].value.operation, "created");
    const busy = sessionCreationPolicyHarness({ projectRuntimeRoot: path.join(root, "busy-runtime"), scope: "project",
      initialSessions: [{ sessionId: "existing-open" }],
      startWorkspaceSetup: () => assert.fail("policy rejection cannot start setup"),
      publishSessionChanged: () => assert.fail("policy rejection cannot publish creation") });
    busy.runtime.learningScope = scope;
    const denied = await runWithProjectRequestContext({ learningScope: scope, vibe64User: actor },
      () => busy.service.createSession({}, { sessionId: `training-${scope.attemptId}`, expectedCommit: "d".repeat(40) }));
    assert.equal(denied.ok, false);
    assert.equal(denied.code, "vibe64_session_creation_limit");
    assert.equal(busy.creationInputs.length, 0);
  });
});


test("a renewal keeps the chat's mode and automatic save, and a Custom chat its model at today's catalogue", async () => {
  const custom = { schema: "vibe64.assistant-selection.v1", engineId: "codex", agentId: "codex", modelProviderId: "deepseek",
    modelId: "deepseek-flash", variantId: "low", catalogRevision: `sha256:${"a".repeat(64)}` };
  const today = `sha256:${"b".repeat(64)}`;
  const steps = { autoSave: false, workInParallel: true, fullTestSuite: true };
  const resolved = [];
  const assistant = createSessionAssistant({
    initializeModelRouting: async () => ({ ok: true }), project: {}, publishSessionChanged: async () => {},
    terminals: {
      async resolveAssistantSelection(input) { resolved.push(input); return { ...input, catalogRevision: today }; },
      async resolveAssistantPurpose({ purpose, override }) {
        return { available: true, effectiveSelection: override?.selection || { ...custom, modelId: `${purpose}-model` }, connectionIdentity: "owner" };
      },
      async requireAssistantSelectionAccess() {}
    }
  });
  const owner = { role: "owner", username: "owner" };
  const renew = (preferences, input = {}) => assistant.resolveSessionStart(input, {
    session: { metadata: { assistant_routing: JSON.stringify(preferences) } }, vibe64User: owner
  });
  const junior = await renew({ mode: "junior", ...steps });
  assert.deepEqual(junior.assistantRouting, { mode: "junior", ...steps });
  assert.equal(junior.assistantSelection.modelId, "junior-model");
  // The kept Custom model is read again at today's revision, so a changed catalogue does not refuse it.
  const kept = await renew({ mode: "custom", ...steps, override: custom });
  assert.deepEqual(resolved, [{ schema: custom.schema, engineId: "codex", agentId: "codex", modelProviderId: "deepseek",
    modelId: "deepseek-flash", variantId: "low" }]);
  assert.deepEqual(kept.assistantRouting, { mode: "custom", ...steps, override: { ...custom, catalogRevision: today } });
  // A model chosen in the renewal dialog replaces it and keeps the switches.
  const chosen = await renew({ mode: "custom", ...steps, override: custom }, { assistantSelection: { ...custom, modelId: "deepseek-pro" } });
  assert.equal(chosen.assistantRouting.override.modelId, "deepseek-pro");
  assert.deepEqual({ ...chosen.assistantRouting, override: null }, { mode: "custom", ...steps, override: null });
  // A new session starts in Auto on the defaults.
  const fresh = await assistant.resolveSessionStart({}, { vibe64User: owner });
  assert.deepEqual(fresh.assistantRouting, { mode: "auto", ...defaultSteps });
});

test("a Custom chat's automatic save choice saves only that choice, after a catalogue change and between a handoff and the turn after it", async () => {
  const lock = agentWriteLockHarness();
  const custom = { agentId: "codex", catalogRevision: `sha256:${"a".repeat(64)}`, engineId: "codex",
    modelId: "gpt-6-sol", modelProviderId: "openai", schema: "vibe64.assistant-selection.v1", variantId: "high" };
  // The handoff turn has reported; the turn after it is being prepared.
  const handoff = { schemaVersion: 8, mode: "custom", status: "working", delivery: "accepted", workflow: true, messageId: "message-1",
    outcome: { decision: "handoff", turnId: "turn-1" }, turnId: "turn-1" };
  const session = { sessionId: "session-1", projectSlug: "project-a", status: "active", metadata: {
    assistant_selection: JSON.stringify(custom), assistant_routing_request: JSON.stringify(handoff),
    assistant_routing: JSON.stringify({ mode: "custom", ...customSteps, override: custom })
  } };
  const runtime = { async getSession() { return session; }, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }, store: { ...lock.store,
    async writeMetadataValue(_id, name, value) { session.metadata[name] = value; }
  } };
  const refused = (name) => async () => { throw new Error(`A switch must not ${name}.`); };
  const service = createService({ project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } }, terminals: {
    resolveAssistantSelection: refused("re-read the catalogue"),
    resolveAssistantPurpose: refused("resolve a purpose"),
    requireAssistantSelectionAccess: refused("check access"),
    agentSessionState: refused("read the turn"),
    cancelAssistantRoutingForSelection: refused("cancel the request"),
    prepareRoutingSelection: refused("replace the conversation"),
    applyGoalSelection: refused("rebind a goal")
  } });
  // The menu sends the chat's mode, every switch and its saved model, which the live catalogue no longer lists.
  const result = await service.updateAssistantSelection(session.sessionId, {
    assistantRouting: { mode: "custom", ...customSteps, override: { ...custom, catalogRevision: `sha256:${"b".repeat(64)}` } },
    vibe64User: { role: "owner", username: "owner" }
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(JSON.parse(session.metadata.assistant_routing), { mode: "custom", ...customSteps, override: custom });
  assert.deepEqual(JSON.parse(session.metadata.assistant_routing_request), handoff);
  assert.deepEqual(JSON.parse(session.metadata.assistant_selection), custom);
});

test("paused goals save next-turn settings without clearing, resuming or replacing the current turn", async () => {
  for (const mode of ["custom", "senior", "junior"]) {
    for (const failure of ["", "active", "other-agent", "rebind", "missing-pin", "stale-pin", "goal-unavailable"]) {
      const lock = agentWriteLockHarness();
      const current = { agentId: "codex", catalogRevision: `sha256:${"a".repeat(64)}`, engineId: "codex",
        modelId: "gpt-6-sol", modelProviderId: "openai", schema: "vibe64.assistant-selection.v1", variantId: "high" };
      const next = { ...current, modelId: "gpt-6-astra", ...(failure === "other-agent" ? { engineId: "claude", agentId: "claude", modelProviderId: "anthropic" } : {}) };
      const nativeGoal = { status: "paused", objective: "Finish the agreed work", tokenBudget: 20000, tokensUsed: 5000 };
      const pinned = { ...nativeGoal, mode: "custom", selection: current };
      const session = { sessionId: "session-1", projectSlug: "project-a", status: "active", metadata: {
        assistant_selection: JSON.stringify(current), assistant_routing_goal: JSON.stringify(pinned),
        assistant_routing: JSON.stringify({ mode: "custom", ...defaultSteps, override: current })
      } };
      if (failure === "missing-pin") delete session.metadata.assistant_routing_goal;
      if (failure === "stale-pin") session.metadata.assistant_routing_goal = JSON.stringify({ ...pinned, status: "active", objective: "Old objective" });
      const original = { ...session.metadata };
      const calls = [];
      const runtime = { async getSession() { return session; }, getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); }, store: { ...lock.store,
        async writeMetadataValue(_id, name, value) { calls.push(name); session.metadata[name] = value; }
      } };
      const service = createService({ project: { async createRuntime() { return runtime; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); } }, terminals: {
        async readAgentGoal() { return { status: failure === "goal-unavailable" ? "unavailable" : "available", goal: nativeGoal }; },
        async resolveAssistantSelection() { return next; },
        async resolveAssistantPurpose() { return { available: true, effectiveSelection: next, connectionIdentity: "same-account" }; },
        async requireAssistantSelectionAccess() {},
        async agentSessionState() { return { turn: { active: failure === "active" }, goal: nativeGoal }; },
        async applyGoalSelection(id, selected, preferences, context) {
          assert.equal(id, session.sessionId); assert.deepEqual(selected, next); assert.equal(preferences.mode, mode);
          assert.equal(context.session, session);
          if (["goal-unavailable", "other-agent"].includes(failure)) return "deferred";
          calls.push("rebind");
          if (failure === "rebind") throw new Error("Routing changed; choose the model again.");
          await runtime.store.writeMetadataValue(id, "assistant_routing_goal", JSON.stringify({ ...pinned, mode, selection: next }));
          return "next-turn";
        },
        async prepareRoutingSelection() { assert.fail("goal settings must not replace the native conversation"); },
        async updateAgentGoal() { throw new Error("Must not resume or clear the native goal"); }
      } });
      const result = await service.updateAssistantSelection(session.sessionId, {
        assistantRouting: { mode, ...(mode === "custom" ? { override: next } : {}) },
        vibe64User: { role: "owner", username: "owner" }
      });
      if (failure === "rebind") {
        assert.equal(result.ok, false, `${mode}/${failure}: ${JSON.stringify(result)}`);
        assert.deepEqual(session.metadata, original);
      } else {
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.deepEqual(JSON.parse(session.metadata.assistant_routing_goal),
          ["goal-unavailable", "other-agent"].includes(failure) ? pinned : { ...pinned, mode, selection: next });
        assert.equal(JSON.parse(session.metadata.assistant_routing).mode, mode);
        assert.deepEqual(JSON.parse(session.metadata.assistant_selection), current);
        assert.deepEqual(calls, ["goal-unavailable", "other-agent"].includes(failure)
          ? ["assistant_routing"] : ["rebind", "assistant_routing_goal", "assistant_routing"]);
      }
      assert.deepEqual(nativeGoal, { status: "paused", objective: "Finish the agreed work", tokenBudget: 20000, tokensUsed: 5000 });
    }
  }
});

test("source pin action keeps the session identity and publishes a list refresh", async () => {
  const lock = agentWriteLockHarness(), calls = [], events = [];
  lock.store.readSessionRenewalStateRecord = async () => "";
  lock.store.runSessionRenewalStateExclusive = async (_sessionId, operation) => operation();
  lock.store.mutateSession = async (_sessionId, operation) => operation();
  lock.store.updatePinnedSession = async (sessionId, pinned) => {
    calls.push({ sessionId, pinned }); return { pinnedSessionId: pinned ? sessionId : "" };
  };
  const service = createService({ project: { createRuntime: async () => ({ store: lock.store }), createRuntimeWithoutSource(options) { return this.createRuntime(options); } }, terminals: {},
    publishSessionChanged: async (...event) => events.push(event) });
  const pin = createSessionActions({ sessions: service }).find(action => action.id === ACTION_PIN_SESSION);
  assert.ok(pin);
  assert.deepEqual(await service.pinSession("source", { pinned: true }), { ok: true, pinnedSessionId: "source" });
  assert.deepEqual(calls, [{ sessionId: "source", pinned: true }]);
  assert.equal(events[0][0], "source"); assert.equal(events[0][1].payload.clientRefresh.includeList, true);
});


test("source pin works during assistant preparation and retains closing and renewal guards", async () => {
  const path = await import("node:path");
  const { writeProjectRuntimeOpenState } = await import("../../packages/vibe64-core/src/server/projectRuntimeOpenState.js");
  const { createSessionRenewalState, writeSessionRenewalState } = await import("../../packages/vibe64-sessions/src/server/sessionRenewalState.js");
  await withTemporaryRoot(async root => {
    const store = createVibe64SessionStore({
      projectContextRoot: root, projectRuntimeRoot: projectRuntimeRoot(root),
      projectSessionSourceRoot: path.join(root, "source")
    });
    await store.createSession({ sessionId: "source", runtimeKind: "genesis" });
    await writeProjectRuntimeOpenState({ projectRuntimeRoot: projectRuntimeRoot(root) });
    const runtime = new Vibe64SessionRuntime({ store, promptEnvironment: { APP_ENV: "test" }, inspectSourceByDefault: false });
    const service = createService({ project: { createRuntime: async () => runtime, createRuntimeWithoutSource(options) { return this.createRuntime(options); } }, terminals: {} });
    const ready = Promise.withResolvers();
    const release = Promise.withResolvers();
    const preparing = runVibe64AgentWriteExclusive(runtime, "source", async () => {
      ready.resolve();
      await release.promise;
    }, { operation: "prepare-agent-session" });
    await ready.promise;
    try {
      assert.deepEqual(await service.pinSession("source", { pinned: true }), { ok: true, pinnedSessionId: "source" });
      await assert.rejects(runtime.markSessionClosing("source"), { code: "vibe64_session_pinned" });
      assert.deepEqual(await service.pinSession("source", { pinned: false }), { ok: true, pinnedSessionId: "" });
    } finally {
      release.resolve();
      await preparing;
    }
    await runtime.markSessionClosing("source");
    assert.equal((await service.pinSession("source", { pinned: true })).code, "vibe64_session_pin_unavailable");
    await runtime.clearSessionClosing("source");
    await writeSessionRenewalState(runtime, "source", createSessionRenewalState({
      sessionId: "source", operationKey: "renewal-pin-test", actor: { id: "owner", name: "Owner" }
    }));
    assert.equal((await service.pinSession("source", { pinned: true })).code, "vibe64_session_pin_renewal_unfinished");
    assert.equal(await store.readPinnedSessionId(), "");
  });
});

test("session actions hide people's approvals and undescribed actions from Colleague; exposed ones are described", () => {
  const actions = createSessionActions({ sessions: withMainChatOperations({}) });
  for (const id of ["read", "edit", "withdraw", "approve", "decline"].map((name) => `vibe64.sessions.main-chat-approvals.${name}`)) {
    assert.equal(actions.find((action) => action.id === id).extensions.assistant.exclude, true, id);
  }
  for (const action of actions.filter(({ extensions }) => !extensions.assistant.exclude)) {
    assert.ok(action.extensions.assistant.description?.trim(), action.id);
  }
});

test("automatic save after a completed plan runs ordinary Save once and reports why it did not", async () => {
  let preferences = { mode: "auto", ...defaultSteps };
  let unsaved = true;
  let refusal = null;
  const saves = [];
  const destination = { mode: "managed_git", repository: "test-project", branch: "main" };
  const session = () => ({ agentRuns: [], sessionId: "session-1", status: "active",
    metadata: { assistant_routing: JSON.stringify(preferences) } });
  const runtime = {
    async getSession() { return session(); },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async listSessionSummaries() { return [session()]; },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask() { return null; },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) { return { ...input.patch, id: taskId, events: [input.event] }; },
      async writeMetadataValue() {}
    }
  };
  let planCompleted;
  createService({
    project: {
      async readCurrentProject() { return { slug: "test-project", repository: { mode: "managed_git", defaultBranch: "main" } }; },
      async createRuntime() { return runtime; },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    async publishSessionChanged() {},
    terminals: {
      setPlanCompleted(handler) { planCompleted = handler; },
      async inspectSessionWork() { return { unsaved, destination }; },
      async saveSessionWork(_sessionId, input) {
        if (refusal) throw Object.assign(new Error(refusal), { code: "vibe64_session_save_conflict" });
        saves.push(input);
        await input.onRepositoryWriteAcquired();
        return { reconciled: true, saveCommit: "def456", status: "saved" };
      }
    }
  });
  const owner = { role: "owner", username: "owner" };
  assert.equal(await planCompleted("session-1", { submittedBy: owner }), "Saved automatically.");
  assert.equal(saves.length, 1);
  assert.deepEqual(saves[0].destinationReview, destination);
  assert.equal(saves[0].vibe64User, owner);
  unsaved = false;
  assert.equal(await planCompleted("session-1", { submittedBy: owner }), "Automatic save: nothing new to save.");
  unsaved = true; refusal = "Update this session before saving.";
  assert.equal(await planCompleted("session-1", { submittedBy: owner }), "Automatic save didn't run: Update this session before saving.");
  refusal = null;
  for (const off of [{ mode: "auto", autoSave: false }, { mode: "senior", autoSave: false }, { mode: "fix" }]) {
    preferences = { ...defaultSteps, ...off };
    assert.equal(await planCompleted("session-1", { submittedBy: owner }), "");
  }
  assert.equal(saves.length, 1);
  // Automatically save changes applies in every main-chat mode.
  preferences = { mode: "junior", ...defaultSteps, autoSave: true };
  assert.equal(await planCompleted("session-1", { submittedBy: owner }), "Saved automatically.");
  assert.equal(saves.length, 2);
});

// Live, 12 Nov: a connected copy's main moved under the session, and automatic save stopped at "jskit-ai has newer
// saved work. Update this session before saving its work." with the plan finished and nothing in the way.
test("automatic save runs the ordinary Update when Save needs it, then saves, and stops only when that Update does", async () => {
  const destination = { mode: "managed_git", repository: "test-project", branch: "main" };
  const session = { agentRuns: [], sessionId: "session-1", status: "active", metadata: { assistant_routing: JSON.stringify({ mode: "senior", ...defaultSteps }) } };
  const tasks = new Map();
  const runtime = {
    async getSession() { return session; },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async listSessionSummaries() { return [session]; },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask(_sessionId, taskId) { return tasks.get(taskId) || null; },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) {
        const task = { ...(input.reset ? {} : tasks.get(taskId)), ...input.patch, id: taskId };
        tasks.set(taskId, task);
        return task;
      },
      async writeMetadataValue(_sessionId, name, value) { session.metadata[name] = value; }
    }
  };
  let behind = true;
  let conflict = null;
  const calls = [];
  let planCompleted;
  createService({
    project: {
      async readCurrentProject() { return { slug: "test-project", repository: { mode: "managed_git", defaultBranch: "main" } }; },
      async createRuntime() { return runtime; },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    async publishSessionChanged() {},
    setupRunner: { async start() { return { state: { status: "ready" }, completion: Promise.resolve() }; } },
    terminals: {
      setPlanCompleted(handler) { planCompleted = handler; },
      async inspectSessionWork() { return { unsaved: true, destination, canonicalCommit: "main-2" }; },
      async saveSessionWork(_sessionId, input) {
        calls.push("save");
        await input.onRepositoryWriteAcquired();
        if (behind) {
          throw Object.assign(new Error("jskit-ai has newer saved work. Update this session before saving its work."),
            { code: "vibe64_session_save_update_required", details: { connectedRepository: "jskit-ai", updateRequired: true } });
        }
        return { reconciled: true, saveCommit: "saved-1", status: "saved" };
      },
      async updateSessionWork(_sessionId, input) {
        calls.push("update");
        await input.onRepositoryWriteAcquired();
        if (conflict) throw conflict;
        behind = false;
        return { canonicalCommit: "main-2", connected: [{ name: "jskit-ai", status: "updated", line: "[Connected] jskit-ai updated." }],
          reconciled: true, status: "updated", updatedPathCount: 0, updatedPaths: [] };
      }
    }
  });
  const owner = { role: "owner", username: "owner" };
  assert.equal(await planCompleted("session-1", { submittedBy: owner }), "Updated this session onto the newer saved work, then saved automatically.");
  assert.deepEqual(calls, ["save", "update", "save"], "the ordinary Update, then the ordinary Save");
  assert.equal(tasks.get("update-session").status, "ready", "the Update is the session's own, recorded in its task");

  // A real conflict stops it, saying so in words, with the one button that leads on.
  behind = true; calls.length = 0;
  conflict = Object.assign(new Error("2 files conflict in jskit-ai."), { code: "vibe64_connected_copy_update_failed", details: {
    connectedRepository: "jskit-ai", conflictPaths: ["packages/a.js", "packages/b.js"],
    conflictRecovery: { connectedRepository: "jskit-ai", conflictPaths: ["packages/a.js", "packages/b.js"], reviewId: "review-1" } } });
  assert.equal(await planCompleted("session-1", { submittedBy: owner }),
    "Automatic save didn't run: this session needed an Update first, and it conflicts with the newer saved work in jskit-ai: " +
    "packages/a.js, packages/b.js. Nothing was saved. Choose Fix it with AI on the Update notice: it repairs that and runs Update. Then choose Save.");
  assert.deepEqual(calls, ["save", "update"], "nothing is saved past a conflict");
  // Any other Update stop is said in its own words, with the same button.
  calls.length = 0;
  conflict = Object.assign(new Error("Files changed while Update ran."), { code: "vibe64_session_update_worktree_changed" });
  assert.match(await planCompleted("session-1", { submittedBy: owner }),
    /^Automatic save didn't run: this session needed an Update first, and Update stopped: Files changed while Update ran\. Nothing was saved\. Choose Fix it with AI on the Update notice/u);
  assert.deepEqual(calls, ["save", "update"]);
});

test("the session's AI saves with the Save automatic save runs, to the destination it has now, and no note steers its turn", async () => {
  let unsaved = true;
  const saves = [];
  const notes = [];
  const destination = { mode: "managed_git", repository: "test-project", branch: "main" };
  const session = () => ({ agentRuns: [{ active: true }], sessionId: "session-1", status: "active",
    metadata: { assistant_routing: JSON.stringify({ mode: "auto", ...defaultSteps }) } });
  const runtime = {
    async getSession() { return session(); },
    getSessionChange(sessionId) { return this.getSession(sessionId); }, getSessionWithoutSource(sessionId) { return this.getSession(sessionId); },
    async listSessionSummaries() { return [session()]; },
    store: {
      async listSessionConversations() { return []; },
      async readBackgroundTask() { return null; },
      async writeBackgroundTaskEvent(_sessionId, taskId, input) { return { ...input.patch, id: taskId, events: [input.event] }; },
      async writeMetadataValue() {}
    }
  };
  let planCompleted;
  let sessionSave;
  createService({
    project: {
      async readCurrentProject() { return { slug: "test-project", repository: { mode: "managed_git", defaultBranch: "main" } }; },
      async createRuntime() { return runtime; },
      createRuntimeWithoutSource(options) { return this.createRuntime(options); }
    },
    async publishSessionChanged() {},
    terminals: {
      setPlanCompleted(handler) { planCompleted = handler; },
      setSessionSave(handler) { sessionSave = handler; },
      setSessionStart() {},
      async inspectSessionWork() { return { unsaved, destination }; },
      async noteMainChat(_sessionId, note) {
        notes.push(note.message);
        return { delivered: true };
      },
      async saveSessionWork(_sessionId, input) {
        saves.push(input);
        await input.onRepositoryWriteAcquired();
        return { reconciled: true, saveCommit: "def456", status: "saved" };
      }
    }
  });
  const owner = { role: "owner", username: "owner" };

  const saved = await sessionSave("session-1", { requestedByAgent: true, vibe64User: owner });

  assert.deepEqual([saved.ok, saved.saveCommit, saves.length], [true, "def456", 1]);
  assert.deepEqual(saves[0].destinationReview, destination);
  assert.equal(saves[0].vibe64User, owner);
  assert.deepEqual(notes, [], "the command's answer tells the AI; a steer would interrupt the command");
  // Automatic save, like the person's Save, still tells a running turn its work was saved.
  assert.equal(await planCompleted("session-1", { submittedBy: owner }), "Saved automatically.");
  assert.equal(notes.length, 1);
  unsaved = false;
  assert.deepEqual(await sessionSave("session-1", { requestedByAgent: true, vibe64User: owner }),
    { ok: false, code: "vibe64_session_save_no_changes", error: "This session has no work to save." });
  assert.equal(saves.length, 2, "work with nothing new never reaches Save");
});

test("a new session whose workspace preparation could not start says so where its notice reads it", async () => {
  for (const [thrown, diagnostic] of [
    [Object.assign(new Error("The session's assistant is writing. Try again when it finishes."), { statusCode: 409, code: "vibe64_agent_write_mode_busy" }),
      "The session's assistant is writing. Try again when it finishes. Use Prepare workspace to try again."],
    [new Error("spawn /workspace/bin/prepare ENOENT"), "Workspace preparation could not start. Use Prepare workspace to try again."]
  ]) {
    await withTemporaryRoot(async (targetRoot) => {
      const harness = sessionCreationPolicyHarness({ projectRuntimeRoot: projectRuntimeRoot(targetRoot),
        startWorkspaceSetup: async () => { throw thrown; } });
      const writes = [];
      harness.runtime.store.writeMetadataValue = async (sessionId, name, value) => { writes.push([sessionId, name, JSON.parse(value)]); };
      const result = await harness.service.createSession({});
      assert.equal(result.ok, true, result.error);
      assert.equal(writes.length, 1);
      assert.deepEqual([writes[0][0], writes[0][1], writes[0][2].status, writes[0][2].diagnostic],
        [result.sessionId, "workspace_setup", "failed", diagnostic]);
    });
  }
});
