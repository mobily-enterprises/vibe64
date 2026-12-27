import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createServiceToolCatalog } from "@jskit-ai/assistant-core/server";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { runWithProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { createSessionChangedPublisher } from "@local/vibe64-core/server/sessionRealtimeEvents";
import { createSessionActions } from "../../packages/vibe64-sessions/src/server/sessionActions.js";
import { createSessionCatalogue } from "../../packages/vibe64-sessions/src/server/sessionCatalogue.js";
import { createSessionStartupRecovery } from "../../packages/vibe64-sessions/src/server/sessionStartupRecovery.js";
import { stopSessionWork } from "../../packages/vibe64-sessions/src/server/sessionShutdown.js";

import {
  Vibe64ProjectFeature
} from "../../packages/vibe64-project/src/server/Vibe64ProjectFeature.js";
import {
  Vibe64SessionsFeature
} from "../../packages/vibe64-sessions/src/server/Vibe64SessionsFeature.js";
import process from "node:process";
import { configureStudioProjectContext } from "@local/vibe64-core/server/studioProjectContext";

// The server configures the Studio project context before any feature reads it.
configureStudioProjectContext({ env: process.env });

test("session discovery pages every archived/open identity through canonical tools while native lists stay complete", async () => {
  const sessions = Array.from({ length: 127 }, (_, i) => ({ sessionId: `session-${i}`, sessionName: `History ${i}`,
    status: "archived", archivedAt: "2026-09-29T00:00:00Z", private: "secret-session" }));
  const result = { ok: true, sessions, unavailableSessions: [{ sessionId: "unavailable", path: "secret-path" }] };
  let calls = 0, allowed = true;
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  registerVibe64ActionContext(actions, {
    projectContext: { currentPracticeProjectScope: () => null, projectsRoot: "/fixture", readWorkspaceProject: async () => ({ project: { path: "/fixture/project" } }) },
    resolveUser: async () => ({ uid: 42, role: "member" }),
    authorizeProject() { if (!allowed) throw Object.assign(new Error("Denied"), { statusCode: 403 }); }
  });
  actions.register({ contributorId: "session-pages", domain: "vibe64", actions: createSessionActions({ sessions: {
    async listArchivedSessions() { calls++; return result; }, async listSessions() { calls++; return result; }
  } }).filter(action => ["vibe64.sessions.archived.list", "vibe64.sessions.list"].includes(action.id))
    .map(action => ({ ...action, channels: ["api", "automation"], surfaces: ["app"] })) });
  const catalog = createServiceToolCatalog(actions), context = { channel: "automation", surface: "app" };
  const toolSet = catalog.resolveToolSet(context);
  // Both list actions, then the catalogue's reader of a cut result, which pages nothing.
  assert.deepEqual(toolSet.tools.map(tool => tool.actionId ?? tool.name).sort(),
    ["assistant_result_read", "vibe64.sessions.archived.list", "vibe64.sessions.list"]);
  for (const tool of toolSet.tools.filter(tool => tool.actionId)) {
    assert.doesNotThrow(() => catalog.toOpenAiToolSchema(tool));
    const seen = [];
    const execute = input => catalog.executeToolCall({ toolName: tool.name, toolSet, context,
      argumentsText: JSON.stringify({ projectSlug: "project", ...input }) });
    for (const sessionOffset of [0, "60", 120]) {
      const page = await execute({ sessionOffset });
      assert.equal(page.ok, true, JSON.stringify(page));
      assert.equal(page.result.sessionCount, 127);
      assert.equal(page.result.nextSessionOffset, Number(sessionOffset) < 120 ? Number(sessionOffset) + 60 : null);
      assert.equal(page.result.unavailableSessionCount, 1);
      assert.equal(page.result.sessionsTruncated, true);
      assert.equal(page.result.sessions[0].archivedAt, sessions[0].archivedAt);
      assert.doesNotMatch(JSON.stringify(page.result), /secret-/);
      seen.push(...page.result.sessions.map(session => session.sessionId));
    }
    assert.deepEqual(seen, sessions.map(session => session.sessionId));
    assert.equal((await execute({ sessionOffset: 999 })).result.sessions.length, 0);
    const native = await actions.execute({ actionId: tool.actionId,
      input: { projectSlug: "project", sessionOffset: 60 }, context: { ...context, channel: "api" } });
    assert.equal(native.sessions.length, 127);
    const before = calls;
    for (const sessionOffset of [-1, 0.5]) assert.equal((await execute({ sessionOffset })).ok, false);
    allowed = false;
    assert.equal((await execute({})).ok, false);
    assert.equal(calls, before);
    allowed = true;
  }
});

test("archived sessions list one page, newest archival first, when History asks for a page", async () => {
  const summaries = Array.from({ length: 75 }, (_, i) => ({ sessionId: `session-${String(i).padStart(2, "0")}`,
    status: "archived", archivedAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() }));
  summaries.push({ sessionId: "missing", unavailable: { code: "vibe64_session_source_required" } });
  const catalogue = createSessionCatalogue({
    project: { createRuntimeWithoutSource: async () => ({ listSessionSummaries: async () => summaries.slice().reverse() }) },
    publishSessionChanged: async () => {},
    sessionPresence: { close() {} },
    terminals: {}
  });
  const first = await catalogue.listArchivedSessions({ sessionLimit: 30 });
  assert.equal(first.ok, true, first.error);
  assert.deepEqual(first.sessions.map(({ sessionId }) => sessionId),
    summaries.slice(0, 75).reverse().slice(0, 30).map(({ sessionId }) => sessionId));
  assert.equal(first.sessionCount, 75);
  assert.equal(first.nextSessionOffset, 30);
  assert.deepEqual(first.unavailableSessions.map(({ sessionId }) => sessionId), ["missing"]);
  const last = await catalogue.listArchivedSessions({ sessionLimit: 30, sessionOffset: 60 });
  assert.deepEqual(last.sessions.map(({ sessionId }) => sessionId), ["session-14", "session-13", "session-12", "session-11", "session-10",
    "session-09", "session-08", "session-07", "session-06", "session-05", "session-04", "session-03", "session-02", "session-01", "session-00"]);
  assert.equal(last.nextSessionOffset, null);
  const whole = await catalogue.listArchivedSessions();
  assert.equal(whole.sessions.length, 75, "Without a page size the list stays complete.");
  assert.equal(whole.sessionCount, undefined);

  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  registerVibe64ActionContext(actions, {
    projectContext: { currentPracticeProjectScope: () => null, projectsRoot: "/fixture", readWorkspaceProject: async () => ({ project: { path: "/fixture/project" } }) },
    resolveUser: async () => ({ uid: 42, role: "member" }),
    authorizeProject() {}
  });
  actions.register({ contributorId: "archived-pages", domain: "vibe64", actions: createSessionActions({ sessions: catalogue })
    .filter(action => action.id === "vibe64.sessions.archived.list")
    .map(action => ({ ...action, channels: ["api", "automation"], surfaces: ["app"] })) });
  const native = await actions.execute({ actionId: "vibe64.sessions.archived.list",
    input: { projectSlug: "project", sessionLimit: "30", sessionOffset: "30" }, context: { channel: "api", surface: "app" } });
  assert.equal(native.sessions.length, 30);
  assert.equal(native.sessions[0].sessionId, "session-44");
  assert.equal(native.nextSessionOffset, 60);
  const catalog = createServiceToolCatalog(actions), context = { channel: "automation", surface: "app" };
  const toolSet = catalog.resolveToolSet(context);
  const [tool] = toolSet.tools;
  const page = await catalog.executeToolCall({ toolName: tool.name, toolSet, context,
    argumentsText: JSON.stringify({ projectSlug: "project", sessionOffset: 70, sessionLimit: 30 }) });
  assert.equal(page.ok, true, JSON.stringify(page));
  assert.deepEqual(page.result.sessions.map(({ sessionId }) => sessionId), ["session-04", "session-03", "session-02", "session-01", "session-00"]);
  assert.equal(page.result.sessionCount, 75);
  assert.equal(page.result.nextSessionOffset, null);
  assert.equal(page.result.sessionsTruncated, true);
});

test("project and sessions expose only named Feature capabilities", () => {
  assert.equal(Vibe64ProjectFeature.id, "vibe64.project");
  assert.deepEqual(Vibe64ProjectFeature.requires, {
    env: "runtime.env",
    events: "runtime.events",
    logger: "runtime.logger",
    http: "runtime.http",
    actionCatalogue: "runtime.actions"
  });
  assert.deepEqual(Vibe64ProjectFeature.provides, {
    project: "vibe64.project"
  });
  assert.equal(Vibe64ProjectFeature.boot, null);

  assert.equal(Vibe64SessionsFeature.id, "vibe64.sessions");
  assert.deepEqual(Vibe64SessionsFeature.requires, {
    accounts: "vibe64.accounts",
    env: "runtime.env",
    events: "runtime.events",
    http: "runtime.http",
    logger: "runtime.logger",
    project: "vibe64.project",
    sourceEditor: "vibe64.source-editor",
    terminals: "vibe64.terminals",
    actionCatalogue: "runtime.actions"
  });
  assert.deepEqual(Vibe64SessionsFeature.provides, {
    sessions: "vibe64.sessions"
  });
  assert.equal(typeof Vibe64SessionsFeature.boot, "function");
  assert.equal(typeof Vibe64SessionsFeature.shutdown, "function");
});

test("project and sessions register routes and captured actions during setup", async () => {
  const projectActions = [];
  const projectRoutes = [];
  const projectOutputs = await Vibe64ProjectFeature.setup({
    actionCatalogue: {
      register(contributor) {
        projectActions.push(contributor);
      }
    },
    env: {},
    logger: console,
    http: {
      router: {
        register(...args) {
          projectRoutes.push(args);
        }
      }
    }
  }, {});

  assert.equal(typeof projectOutputs.project.createRuntime, "function");
  assert.equal(projectActions.length, 1);
  assert.equal(projectActions[0].contributorId, "vibe64.project");
  assert.deepEqual(projectActions[0].actions.map(({ id }) => id).sort(), [
    "vibe64.project.collaboration.save",
    "vibe64.project.connections.save",
    "vibe64.project.development-database.scope.save",
    "vibe64.project.engineering.profile.save",
    "vibe64.project.engineering.read",
    "vibe64.project.env.download",
    "vibe64.project.env.read",
    "vibe64.project.env.secret.reveal",
    "vibe64.project.env.user-values.save",
    "vibe64.project.onboarding.read",
    "vibe64.project.preview-identities.read",
    "vibe64.project.preview-identities.save",
    "vibe64.project.projects.create",
    "vibe64.project.projects.list",
    "vibe64.project.projects.select",
    "vibe64.project.prompt-hints.save",
    "vibe64.project.repository.remote",
    "vibe64.project.repository.remote.read",
    "vibe64.project.repository.branches.read",
    "vibe64.project.repository.branches.overview",
    "vibe64.project.repository.branches.compare",
    "vibe64.project.repository.workflow.save",
    "vibe64.project.settings.read",
    "vibe64.project.stack.services.add",
    "vibe64.project.stack.services.read",
    "vibe64.project.templates.apply",
    ...["list", "read", "create", "edit", "comment", "edit-comment", "state", "labels", "create-label", "set-labels", "mentions"].map((operation) => `vibe64.project.issues.${operation}`),
    ...["list", "read", "ready", "update-branch", "merge"].map((operation) => `vibe64.project.pull-requests.${operation}`)
  ].sort());
  assert.equal(projectRoutes.filter(([, route]) => !route.startsWith("/api/learning/")).length, projectActions[0].actions.length);
  // Learning v2: a practice project's Dashboard is an ordinary project's; the
  // project registers no lesson URLs.
  assert.deepEqual(projectRoutes.filter(([, route]) => route.startsWith("/api/learning/")), []);
  for (const suffix of ["/env/reveal", "/env/download"]) {
    assert.equal(
      projectRoutes.some(([method, path]) => method === "POST" && path.endsWith(suffix)),
      true,
      `the uncached owner-only ${suffix} transport is registered with its action`
    );
  }
  assert.equal(projectActions[0].actions.some((action) => Object.hasOwn(action, "dependencies")), false);

  const sessionActions = [];
  const sessionRoutes = [];
  const configurationReads = [];
  const templateObservers = [];
  let sessionUpdate = null;
  let sessionSave = null;
  let sessionStart = null;
  const eventHandlers = [];
  const sessionCatalogue = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  const sessionOutputs = await Vibe64SessionsFeature.setup({
    actionCatalogue: {
      ...sessionCatalogue,
      register(contributor) {
        sessionActions.push(contributor);
        return sessionCatalogue.register(contributor);
      }
    },
    env: {},
    events: {
      async publish() {},
      register(handler) {
        eventHandlers.push(handler);
      }
    },
    http: {
      router: {
        register(...args) {
          sessionRoutes.push(args);
        }
      }
    },
    project: { async createRuntime() { return {}; }, createRuntimeWithoutSource(options) { return this.createRuntime(options); }, setTemplateApplicationObserver(observer) { templateObservers.push(observer); } },
    renewalActorResolver: async () => null,
    sourceEditor: { async readIntegrations(input) {
      configurationReads.push(input);
      return { ok: true, baseHash: "verified-configuration" };
    } },
    terminals: {
      openBrowserConversation() { throw new Error("Feature setup must not open a native conversation."); },
      setPlanCompleted() {},
      setSessionSave(handler) { sessionSave = handler; },
      setSessionStart(handler) { sessionStart = handler; },
      setSessionUpdate(handler) { sessionUpdate = handler; },
      waitForWorkspaceSetup: () => null,
      workspaceSetupIsRunning: () => false,
      async resumeIntegrationContinuation(_sessionId, _input, options) {
        assert.deepEqual(await options.readIntegrationConfiguration(), { ok: true, baseHash: "verified-configuration" });
        return { ok: true };
      }
    }
  }, {});

  assert.equal(typeof sessionOutputs.sessions.createSession, "function");
  assert.equal(sessionUpdate, sessionOutputs.sessions.updateSessionWork, "the session helper's update runs the sessions' own Update");
  assert.equal(typeof sessionSave, "function", "the session helper's save runs the sessions' own Save");
  assert.equal(typeof sessionStart, "function", "a session with no AI chosen chooses it as a new session does");
  assert.deepEqual(templateObservers.map((observer) => typeof observer), ["function"], "applying a starter prepares its session workspace");
  await assert.rejects(
    () => Vibe64SessionsFeature.setup({ renewalActorResolver: {} }, {}),
    /must be a function or null/u
  );
  // A working turn's start, changes and end reach the conversation size watch (conversationSizeWatch.js).
  const turnEvent = (reason) => ({ type: "entity.changed", entity: "session", realtime: { payload: { reason } } });
  assert.deepEqual(eventHandlers.map(({ id }) => id), ["vibe64.sessions.conversation-size-watch"]);
  assert.deepEqual(["claude-stream-turn-active", "codex-app-server-turn-idle", "session-agent-message-accepted"]
    .map((reason) => eventHandlers[0].matches(turnEvent(reason))), [true, true, false]);
  assert.equal(sessionActions.length, 1);
  assert.equal(sessionActions[0].contributorId, "vibe64.sessions");
  assert.deepEqual(sessionActions[0].actions.map(({ id }) => id).sort(), [
    "vibe64.assistants.capabilities.list",
    "vibe64.assistants.model-access.update",
    "vibe64.repository.history.diff.inspect",
    "vibe64.repository.history.files.inspect",
    "vibe64.repository.history.inspect",
    "vibe64.sessions.agent-message.send",
    "vibe64.sessions.agent-turn.background-item.stop",
    "vibe64.sessions.agent-turn.interrupt",
    "vibe64.sessions.archive",
    "vibe64.sessions.archive.start",
    "vibe64.sessions.archived.list",
    "vibe64.sessions.assistant-access.inspect",
    "vibe64.sessions.assistant-selection.update",
    "vibe64.sessions.changes.diff.inspect",
    "vibe64.sessions.changes.inspect",
    "vibe64.sessions.conversation-log.read",
    "vibe64.sessions.conversation.context.read",
    "vibe64.sessions.conversation.zap",
    "vibe64.sessions.create",
    "vibe64.sessions.create.start",
    "vibe64.sessions.current.update",
    "vibe64.sessions.inspect",
    "vibe64.sessions.integration-setup.resume",
    "vibe64.sessions.integration-setup.skip",
    "vibe64.sessions.list",
    ...["approve", "decline", "edit", "read", "withdraw"].map((operation) => `vibe64.sessions.main-chat-approvals.${operation}`),
    "vibe64.sessions.pin",
    "vibe64.sessions.presence.update",
    "vibe64.sessions.preview-state.broadcast",
    "vibe64.sessions.pull-request.create",
    "vibe64.sessions.pull-request.start",
    "vibe64.sessions.rename",
    "vibe64.sessions.renewal.cancel",
    "vibe64.sessions.renewal.confirm",
    "vibe64.sessions.renewal.draft.request",
    "vibe64.sessions.renewal.draft.update",
    "vibe64.sessions.renewal.inspect",
    "vibe64.sessions.renewal.retry",
    "vibe64.sessions.updates.apply",
    "vibe64.sessions.updates.check",
    "vibe64.sessions.updates.start",
    "vibe64.sessions.work.inspect",
    "vibe64.sessions.work.save",
    "vibe64.sessions.work.save.start",
    "vibe64.sessions.workspace-setup.retry"
  ]);
  const contextRead = sessionActions[0].actions.find(action => action.id === "vibe64.sessions.conversation.context.read");
  assert.deepEqual(contextRead.channels, ["internal"]);
  assert.equal(contextRead.extensions.assistant.exclude, true);
  const internalActionIds = sessionActions[0].actions.filter(action => action.channels?.join() === "internal").map(({ id }) => id).sort();
  assert.deepEqual(internalActionIds, [
    "vibe64.sessions.conversation.context.read"
  ]);
  // The new session, Archive, Save, Update and Create pull request buttons' routes run the actions that answer once
  // the work starts, or while it goes on; the actions that wait for its outcome are the assistant's tools.
  const routedByStartActions = ["vibe64.sessions.archive", "vibe64.sessions.create", "vibe64.sessions.pull-request.create",
    "vibe64.sessions.updates.apply", "vibe64.sessions.work.save"];
  assert.equal(sessionRoutes.length, sessionActions[0].actions.length - internalActionIds.length - routedByStartActions.length,
    "internal actions, including the conversation access query, have no HTTP route");
  assert.equal(sessionActions[0].actions.some((action) => Object.hasOwn(action, "dependencies")), false);
  const resumed = await sessionOutputs.sessions.resumeIntegrationContinuation("session-1", {
    turnId: "000001", requestId: "a".repeat(64)
  });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.deepEqual(configurationReads, [{ sessionId: "session-1" }]);

  // Shutdown releases the approval count reader setup registered, stops the sessions' work and clears every slot setup filled.
  const invalidations = [];
  const cleared = [];
  await Vibe64SessionsFeature.shutdown({
    project: { setTemplateApplicationObserver(observer) { cleared.push(["templateApplicationObserver", observer]); } },
    terminals: {
      async invalidateAgentRuntimes(input) { invalidations.push(input); return { ok: true }; },
      setConversationLimit(limit) { cleared.push(["conversationLimit", limit]); },
      setPlanCompleted(handler) { cleared.push(["planCompleted", handler]); },
      setSessionSave(handler) { cleared.push(["sessionSave", handler]); },
      setSessionStart(handler) { cleared.push(["sessionStart", handler]); },
      setSessionUpdate(handler) { cleared.push(["sessionUpdate", handler]); }
    }
  }, { outputs: sessionOutputs });
  assert.deepEqual(invalidations, [{ reason: "server-shutdown" }]);
  assert.deepEqual(cleared, [["conversationLimit", null], ["templateApplicationObserver", null], ["planCompleted", null], ["sessionUpdate", null], ["sessionSave", null], ["sessionStart", null]]);
});

test("sessions start standalone renewal recovery without blocking Feature boot", async () => {
  let resumeCalls = 0;
  let renewalWorkClosed = false;
  const shutdownEvents = [];
  let finishRecovery;
  const recovery = new Promise((resolve) => {
    finishRecovery = resolve;
  });
  const sessions = withStartupRecovery({
    async closeSessionRenewalWork() {
      renewalWorkClosed = true;
      shutdownEvents.push("close-renewal-admission");
    },
    closeSessionPresence() {},
    async resumeSessionArchives() { return { failures: [] }; },
    async resumeSessionRenewals() {
      resumeCalls += 1;
      return recovery;
    }
  });
  const bootResult = Vibe64SessionsFeature.boot({
    project: selectedProject
  }, {
    outputs: { sessions }
  });

  assert.equal(bootResult, undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(resumeCalls, 1);
  let shutdownSettled = false;
  const shutdown = stopSessionWork({
    sessions,
    terminals: {
      async invalidateAgentRuntimes(input) {
        assert.deepEqual(input, { reason: "server-shutdown" });
        shutdownEvents.push("invalidate-agent-runtimes");
        finishRecovery();
        return { ok: true };
      }
    }
  }).then(() => {
    shutdownSettled = true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(renewalWorkClosed, true);
  assert.deepEqual(shutdownEvents, [
    "close-renewal-admission",
    "invalidate-agent-runtimes"
  ]);
  await shutdown;
  assert.equal(shutdownSettled, true);

  Vibe64SessionsFeature.boot({
    project: selectedProject
  }, {
    outputs: { sessions }
  });
  assert.equal(resumeCalls, 1, "Feature shutdown permanently closes its recovery task");

  Vibe64SessionsFeature.boot({
    project: { targetRoot: "" }
  }, {
    outputs: {
      sessions: withStartupRecovery({
        async resumeSessionArchives() { return { failures: [] }; },
        async resumeSessionRenewals() {
          resumeCalls += 1;
        }
      })
    }
  });
  assert.equal(
    resumeCalls,
    1,
    "catalogue boot recovery is owned by the catalog-aware host boundary"
  );

  // A renewal recovery that throws neither blocks boot nor goes unreported: it is logged as a recovery failure.
  const recoveryWarnings = [];
  const failingRenewalRecovery = withStartupRecovery({
    async closeSessionRenewalWork() {},
    closeSessionPresence() {},
    async resumeSessionArchives() { return { failures: [] }; },
    async resumeSessionRenewals() {
      throw new Error("Expected detached recovery failure");
    }
  }, { ...silentLogger, warn(fields) { recoveryWarnings.push(fields); } });
  assert.equal(Vibe64SessionsFeature.boot({
    project: selectedProject
  }, {
    outputs: { sessions: failingRenewalRecovery }
  }), undefined);
  // Boot starts the recovery detached; shutdown then waits for the step in progress.
  await new Promise((resolve) => setImmediate(resolve));
  await recoveryShutdown(failingRenewalRecovery);
  assert.deepEqual(recoveryWarnings.map(({ code, error, event }) => ({ code, error, event })), [{
    code: "vibe64_session_renewal_recovery_failed",
    error: "Expected detached recovery failure",
    event: "vibe64.sessions.recovery.session_failed"
  }]);

  await assert.rejects(
    () => Vibe64SessionsFeature.setup({
      project: {},
      renewalActorResolver: {},
      terminals: {}
    }, {}),
    /must be a function or null/u
  );
});

// The project a server started for one project holds, as its project service
// resolves it outside any request.
const selectedProject = {
  targetRoot: "/tmp/selected-project",
  currentProjectSlug: () => "selected",
  runInProjectContext: (slug, operation) => runWithProjectRequestContext({ slug }, operation)
};

/**
 * A sessions double whose startup recovery is the service's own, over the
 * double's archive and renewal resumption, in the selected project.
 */
function withStartupRecovery(sessions, logger = silentLogger) {
  const recovery = createSessionStartupRecovery({
    logger,
    project: selectedProject,
    resumeSessionArchives: (options) => sessions.resumeSessionArchives(options),
    resumeSessionRenewals: () => sessions.resumeSessionRenewals()
  });
  return {
    // No Save or Update started from a button, and no held Main chat message, runs in these doubles.
    closeHeldMessages: async () => {},
    settleStartedWork: async () => {},
    ...sessions,
    resumeInterruptedWork: recovery.start,
    stopResumingInterruptedWork: recovery.stop
  };
}

// Startup recovery runs outside any request. An archive or renewal it finishes
// still reaches the pages that show its session.
test("startup recovery's session changes reach the recovered project's pages", async () => {
  const published = [];
  const publish = createSessionChangedPublisher({ events: { async publish(event) { published.push(event); } } });
  const sessions = withStartupRecovery({
    async closeSessionRenewalWork() {},
    closeSessionPresence() {},
    async resumeSessionArchives() {
      await publish("archived-a", { reason: "session-archived" });
      return { failures: [] };
    },
    async resumeSessionRenewals() {
      await publish("renewing-b", { reason: "session-renewal-completed" });
      return { failures: [] };
    }
  });
  Vibe64SessionsFeature.boot({ project: selectedProject }, { outputs: { sessions } });
  await new Promise((resolve) => setImmediate(resolve));
  await recoveryShutdown(sessions);
  assert.deepEqual(published.filter(({ type }) => type === "entity.changed").map(({ realtime }) => realtime.audience), [
    { room: "vibe64:project:selected:session:archived-a" },
    { room: "vibe64:project:selected:session:renewing-b" }
  ]);
});

function recoveryShutdown(sessions) {
  return stopSessionWork({
    sessions,
    terminals: { async invalidateAgentRuntimes() { return { ok: true }; } }
  });
}

test("startup recovery resumes renewals after archive recovery fails and logs each failure with its session", async () => {
  const warnings = [];
  let renewalsResumed = 0;
  const sessions = withStartupRecovery({
    async closeSessionRenewalWork() {},
    closeSessionPresence() {},
    async resumeSessionArchives() {
      throw Object.assign(new Error("Cannot archive Vibe64 session closed-a: tar failed"), {
        code: "vibe64_session_archive_write_failed"
      });
    },
    async resumeSessionRenewals() {
      renewalsResumed += 1;
      return { failures: [{ code: "vibe64_session_renewal_state_unreadable", error: "Session renewal state is unreadable.",
        sessionId: "renewing-b" }] };
    }
  }, { ...silentLogger, warn(fields, message) { warnings.push({ fields, message }); } });
  Vibe64SessionsFeature.boot({ project: selectedProject }, { outputs: { sessions } });
  await new Promise((resolve) => setImmediate(resolve));
  await recoveryShutdown(sessions);
  assert.equal(renewalsResumed, 1, "an archive recovery failure must not skip renewal recovery");
  assert.deepEqual(warnings.map(({ fields }) => ({ code: fields.code, event: fields.event, sessionId: fields.sessionId })), [
    { code: "vibe64_session_archive_write_failed", event: "vibe64.sessions.recovery.session_failed", sessionId: undefined },
    { code: "vibe64_session_renewal_state_unreadable", event: "vibe64.sessions.recovery.session_failed", sessionId: "renewing-b" }
  ]);
  assert.match(warnings[0].fields.error, /closed-a/u);
});

test("shutdown stops the startup archive loop instead of waiting for every pending archive", async () => {
  let archiveSignal;
  let renewalsResumed = 0;
  const sessions = withStartupRecovery({
    async closeSessionRenewalWork() {},
    closeSessionPresence() {},
    async resumeSessionArchives({ signal } = {}) {
      archiveSignal = signal;
      await new Promise((resolve) => {
        const fallback = setTimeout(resolve, 2_000);
        signal?.addEventListener("abort", () => { clearTimeout(fallback); resolve(); }, { once: true });
      });
      return { failures: [] };
    },
    async resumeSessionRenewals() { renewalsResumed += 1; return { failures: [] }; }
  });
  Vibe64SessionsFeature.boot({ project: selectedProject }, { outputs: { sessions } });
  await new Promise((resolve) => setImmediate(resolve));
  await recoveryShutdown(sessions);
  // The loop ends only on this signal (its 2 s fallback is far past any shutdown), so an aborted signal is the proof.
  assert.equal(archiveSignal?.aborted, true, "shutdown stopped the archive loop instead of waiting for it");
  assert.equal(renewalsResumed, 0, "no renewal starts after shutdown began");
});

test("sessions reject a fulfilled but unsuccessful agent-runtime shutdown", async () => {
  const invalidation = {
    failed: [{ code: "test_runtime_exit_unverified" }],
    ok: false
  };
  await assert.rejects(
    () => stopSessionWork({
      sessions: withStartupRecovery({
        async closeSessionRenewalWork() {},
        closeSessionPresence() {}
      }),
      terminals: {
        async invalidateAgentRuntimes(input) {
          assert.deepEqual(input, { reason: "server-shutdown" });
          return invalidation;
        }
      }
    }),
    (error) => (
      error instanceof AggregateError &&
      error.errors.some((failure) => (
        failure?.code === "vibe64_agent_runtime_shutdown_failed" &&
        failure.details === invalidation
      ))
    )
  );
});

test("project and sessions package declarations contain no scaffold or container metadata", async () => {
  for (const packagePath of [
    "packages/vibe64-project/package.json",
    "packages/vibe64-sessions/package.json"
  ]) {
    const source = await readFile(packagePath, "utf8");
    const declaration = JSON.parse(source);
    assert.equal(Object.hasOwn(declaration.jskit, "mutations"), false);
    assert.doesNotMatch(source, /containerTokens|scaffoldMode|scaffoldShape/u);
  }
});
