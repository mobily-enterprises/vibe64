import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";
import { defineVibe64AssistantSelection } from "@local/vibe64-runtime/shared";
import { SESSION_SOURCE_PATH_AUTHORITY_MANAGED } from "../../packages/vibe64-core/src/server/sessionSourcePath.js";
import { createVibe64SessionStore } from "../../packages/vibe64-runtime/src/server/sessionStore.js";
import { createService as createTerminalService } from "../../packages/vibe64-terminals/src/server/service.js";
import { createSessionCatalogue } from "../../packages/vibe64-sessions/src/server/sessionCatalogue.js";
import { createSessionAssistant } from "../../packages/vibe64-sessions/src/server/sessionAssistant.js";
import { terminalsServiceCollaborators } from "../fixtures/terminalsServiceCollaborators.js";
import { fixture as routingFixture } from "../fixtures/assistantRouting.js";

// The server configures the Studio project context before any feature reads it.
configureStudioProjectContext({ env: process.env });

// A session that has no AI chosen: its assistant_selection, a trusted record since 3 Dec 2026, never came over (one
// restored from an archive made before then, or a copy of a session whose private records stayed behind). Opening it
// shows it with no AI started, and its first message chooses the AI a new session would, for its own chat mode.

async function sessionWithoutSelection(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "vibe64-missing-selection-"));
  const projectContextRoot = path.join(root, "authority");
  const projectRuntimeRoot = path.join(root, "runtime");
  const sourcePath = path.join(root, "managed", "sessions", "active", "session-1", "source");
  // The Codex runtime's home is the test's own, never the machine's HOME.
  const codexToolHomeSource = path.join(root, "codex-home");
  await Promise.all([sourcePath, projectContextRoot, projectRuntimeRoot, codexToolHomeSource].map((folder) => mkdir(folder, { recursive: true })));
  const store = createVibe64SessionStore({
    logger: silentLogger,
    projectContextRoot,
    projectRuntimeRoot,
    projectSessionSourceRoot: path.join(root, "managed", "sessions")
  });
  await store.createSession({
    sessionId: "session-1",
    runtimeKind: "genesis",
    metadata: {
      // The session ran on Claude: its native conversation's identity is an ordinary record and came over.
      agent_identity_conversation_id: "native-1",
      agent_identity_provider: "claude",
      assistant_routing: JSON.stringify({ mode: "senior" }),
      repository_mode: "local_source",
      source_kind: "session_clone",
      source_path: sourcePath,
      source_path_authority: SESSION_SOURCE_PATH_AUTHORITY_MANAGED
    }
  });
  const runtime = {
    projectContextRoot,
    stateRoot: projectRuntimeRoot,
    store,
    getSession: (sessionId) => store.readSession(sessionId),
    getSessionWithoutSource: (sessionId) => store.readSession(sessionId),
    readConversationLogPage: (sessionId, options) => store.readConversationLogPage(sessionId, options),
    async resolvePromptEnvironment() { return {}; }
  };
  const project = {
    currentServiceDataRoot: () => path.join(root, "service-data"),
    createSessionStore: () => store,
    createRuntime: () => runtime,
    createRuntimeWithoutSource: () => runtime,
    currentTargetRoot: () => projectContextRoot,
    async readCurrentProject() { return { projectContextRoot, slug: "shop" }; },
    async runInProjectContext(_context, operation) { return operation(); }
  };
  const terminals = createTerminalService(terminalsServiceCollaborators({
    logger: silentLogger,
    project,
    codexTerminalController: {
      codexToolHomeRequired: false,
      codexToolHomeSource,
      codexAppServerProviderOptions: { systemRoot: path.join(root, "system") }
    },
    env: {
      VIBE64_AGENT_RUNTIME_DIR: path.join(root, "agent-runtimes"),
      VIBE64_SYSTEM_ROOT: path.join(root, "system"),
      VIBE64_RUNTIME_NAMESPACE: "test",
      VIBE64_WORKSPACE: "test"
    }
  }));
  t.after(async () => {
    await terminals.close();
    await rm(root, { force: true, recursive: true });
  });
  assert.equal((await store.readSession("session-1")).metadata.assistant_selection, undefined);
  return { project, runtime, store, terminals };
}

test("a session with no AI chosen opens: inspect answers with no agent state, and preparing it answers not started", async (t) => {
  const { project, runtime, store, terminals } = await sessionWithoutSelection(t);
  const catalogue = createSessionCatalogue({
    project,
    publishSessionChanged: async () => null,
    sessionPresence: { close() {} },
    terminals
  });
  const inspected = await catalogue.inspectSession("session-1");
  assert.equal(inspected.ok, true, inspected.error);
  assert.equal(inspected.sessionId, "session-1");
  assert.equal(inspected.agentSession, null, "no agent state is started");

  const vibe64User = { role: "owner", username: "owner" };
  const prepared = await terminals.ensureAgentSession("session-1", { runtime, vibe64User });
  assert.deepEqual(prepared, { ok: true, sessionId: "session-1", started: false });
  // Opening chose nothing: the first message does.
  assert.equal((await store.readSession("session-1")).metadata.assistant_selection, undefined);
});

/**
 * The routing fixture's session with its record removed, its Senior chat mode kept, and the sessions owner's
 * resolveSessionStart (the one a new session starts with) given to routing, as the sessions feature gives it.
 * @param {import("node:test").TestContext} t
 * @param {(assignments: object) => object} [routing] the workspace's routing, from the fixture's own
 */
async function seniorSessionWithoutSelection(t, routing = (assignments) => assignments) {
  const f = await routingFixture(t, { mode: "senior" });
  const fixtureSenior = defineVibe64AssistantSelection(f.assignments.senior);
  delete f.metadata.assistant_selection;
  const assignments = routing(f.assignments);
  await f.configuration.write({ owner: assignments, nonOwner: {} }, 1);
  const sessionAssistant = createSessionAssistant({
    initializeModelRouting: async () => ({ ok: true }),
    project: {},
    publishSessionChanged: async () => null,
    terminals: {
      resolveAssistantPurpose: (input, options, extra) => f.agent.resolveAssistantPurpose(input, options, extra),
      requireAssistantSelectionAccess: async () => {},
      resolveAssistantSelection: async (selection) => selection
    }
  });
  return { ...f, assignments, fixtureSenior, service: f.restart({ resolveSessionStart: sessionAssistant.resolveSessionStart }) };
}

test("the first message records the AI the workspace's routing gives the session's chat mode, then goes to it", async (t) => {
  const f = await seniorSessionWithoutSelection(t);
  await f.service.send("session-1", { messageId: "request-1", message: "Add the required name", submissionKind: "send" }, f.context);
  assert.deepEqual(JSON.parse(f.metadata.assistant_selection), { ...defineVibe64AssistantSelection(f.assignments.senior) });
  assert.equal(f.sends.length, 1, f.state()?.error);
  assert.equal(f.sends[0].input.messageId, "request-1");
});

test("another routing records another AI: the recorded choice is the routing's, never a default", async (t) => {
  const f = await seniorSessionWithoutSelection(t, (assignments) => ({
    ...assignments,
    senior: { ...assignments.senior, modelId: "gpt-6-luna", variantId: "low", selectionSource: "explicit" }
  }));
  await f.service.send("session-1", { messageId: "request-1", message: "Add the required name", submissionKind: "send" }, f.context);
  const recorded = JSON.parse(f.metadata.assistant_selection);
  assert.deepEqual(recorded, { ...defineVibe64AssistantSelection(f.assignments.senior) });
  assert.deepEqual([recorded.modelId, recorded.variantId], ["gpt-6-luna", "low"]);
  assert.notDeepEqual(recorded, { ...f.fixtureSenior }, "the choice follows the routing, not the routing the fixture began with");
  assert.equal(f.sends.length, 1, f.state()?.error);
});
