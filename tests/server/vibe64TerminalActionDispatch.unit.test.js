import { createPreviewDiagnosticRecorder } from "../../packages/vibe64-terminals/src/server/previewDiagnostics.js";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { currentProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { ACTION_READ_CANONICAL_AGENT_GOAL, ACTION_UPDATE_CANONICAL_AGENT_GOAL, createTerminalActions } from "../../packages/vibe64-terminals/src/server/terminalActions.js";
import { createTerminalControls } from "../../packages/vibe64-terminals/src/server/terminalControls.js";
import { ACTION_READ_CONVERSATION_CONTEXT, createSessionActions } from "../../packages/vibe64-sessions/src/server/sessionActions.js";
import { withMainChatOperations } from "./vibe64SessionsTestHelpers.js";
import { createMainBrowserConversations } from "../../packages/vibe64-sessions/src/server/mainBrowserConversations.js";
import { mainConversationId } from "../../packages/vibe64-sessions/src/shared/conversationIdentity.js";
import { registerRoutes } from "../../packages/vibe64-terminals/src/server/registerRoutes.js";
import { assistantCallFor, findRegisteredRoute, routeProjectParams, testReply, testRouteApp, withRouteProject } from "./vibe64RouteTestHelpers.js";

function catalogue(terminals, projectContext, { resolveUser, authorizeProject } = {}) {
  const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
  actions.register({ contributorId: "terminals", domain: "terminals", actions: createTerminalActions({ terminals }).map((action) => ({
    channels: ["api", "automation"], surfaces: ["app"], ...action
  })) });
  registerVibe64ActionContext(actions, { projectContext,
    resolveUser: resolveUser || (async () => ({ username: "owner", role: "owner" })),
    authorizeProject: authorizeProject || (async () => {})
  });
  return actions;
}

// The owner, 13 Dec 2026: a plan's Review and Deslop never count as a pass, so no route or action marks a pass done; a
// pass's mark moves only when the pass itself runs. The person's Leave out and Add of a running pass's files settle its
// ledger, and their Abandon ends its run unrecorded: neither marks it done (passLedgerPerson.js).
test("no route or action marks a pass done: the passes have their list, a suggestion's Later and Dismiss, Leave out and Add, and Abandon", async () => {
  await withRouteProject(async ({ apiRouteBase, projectContext }) => {
    const app = testRouteApp();
    registerRoutes(app.http, { localhostCheckBypassed: true, fastify: { get() {} }, projectContext, terminals: {} });
    assert.equal(findRegisteredRoute(app, { method: "POST", path: `${apiRouteBase}/vibe64/sessions/:sessionId/passes/done` }), null);
    assert.deepEqual(app.registeredRoutes.filter(({ path: route }) => route.includes("/passes")).map(({ method, path: route }) => `${method} ${route}`),
      [`GET ${apiRouteBase}/vibe64/sessions/:sessionId/passes`, `POST ${apiRouteBase}/vibe64/sessions/:sessionId/passes/recommendation`,
        `POST ${apiRouteBase}/vibe64/sessions/:sessionId/passes/ledger`, `POST ${apiRouteBase}/vibe64/sessions/:sessionId/passes/abandon`]);
    assert.deepEqual(createTerminalActions({ terminals: {} }).map(({ id }) => id).filter((id) => /\.pass/u.test(id)),
      ["vibe64.terminals.passes.read", "vibe64.terminals.pass-recommendation.change", "vibe64.terminals.pass-files.decide",
        "vibe64.terminals.pass-run.abandon"]);
  });
});

test("terminal and output HTTP operations share validated actions and fresh authority with automation", async () => {
  await withRouteProject(async ({ apiRouteBase, projectContext, slug }) => {
    const owner = { username: "owner", role: "owner" };
    let allowed = true;
    const calls = [];
    const cases = [
      ["GET", "/codex-terminal", "global-terminal.status", "globalCodexTerminalState", {}],
      ["POST", "/codex-terminal", "global-terminal.start", "startGlobalCodexTerminal", {}],
      ["POST", "/project-runtime/open", "project-runtime.open", "openProjectRuntimeForPage", { reason: "project-open" }],
      ["POST", "/project-runtime/close", "project-runtime.close", "closeProjectRuntime", { reason: "user-request" }],
      ["GET", "/sessions/:sessionId/outputs", "outputs.read", "outputTargetStatus", {}],
      ["POST", "/sessions/:sessionId/preview-diagnostics", "preview-diagnostics.record", "recordPreviewDiagnostic", { enabled: true, event: "resource.failed", resourceUrl: "https://preview.example/src/jobs.js" }],
      ["POST", "/sessions/:sessionId/output-runs", "output-target.start", "startOutputTargetTerminal", { outputTargetId: "web", outputParameters: { audience: "Preview" }, forceRestart: true }],
      ["POST", "/sessions/:sessionId/output-runs/open", "output-target.open", "openOutputTarget", {}],
      ["POST", "/sessions/:sessionId/output-runs/:terminalSessionId/stop", "output-target.stop", "stopOutputTargetTerminal", {}],
      ["POST", "/sessions/:sessionId/preview-identity", "preview-identity.select", "selectPreviewIdentity", { mode: "identity", identityName: "editor" }],
      ["POST", "/sessions/:sessionId/agent-terminal", "agent-terminal.start", "startAgentTerminal", { originId: "tab:owner", size: { cols: 80, rows: 24 } }],
      ["GET", "/sessions/:sessionId/agent-goal", "agent-goal.read", "readAgentGoal", {}],
      ["POST", "/sessions/:sessionId/agent-goal", "agent-goal.update", "updateAgentGoal", { action: "resume", threadId: "thread-1", createdAt: 123.456, objective: " Preserve exact whitespace. " }],
      ["GET", "/sessions/:sessionId/agent-plan-usage", "agent-plan-usage.read", "readAgentPlanUsage", {}],
      ["GET", "/sessions/:sessionId/passes", "passes.read", "readSessionPasses", {}],
      ["POST", "/sessions/:sessionId/passes/recommendation", "pass-recommendation.change", "changePassRecommendation", { passId: "quality-pass", action: "snooze" }],
      ["GET", "/sessions/:sessionId/work-plan", "work-plan.read", "readSessionWorkPlan", { offset: 0, limit: 1000 }],
      ["POST", "/sessions/:sessionId/work-plan/archive", "work-plan.archive", "archiveSessionWorkPlan", { expectedRevision: "a".repeat(64), expectedProgressRevision: "" }],
      ["POST", "/sessions/:sessionId/work-plan/restore", "work-plan.restore", "restoreSessionWorkPlan", { archiveId: "b".repeat(64) }],
      // Read coverage is read only, for the editor: not an assistant tool.
      ["GET", "/sessions/:sessionId/read-coverage", "read-coverage.read", "readSessionReadCoverage", { files: "src/*.js", at: "HEAD" }],
      ["POST", "/sessions/:sessionId/agent-session", "agent-session.prepare", "prepareAgentSession", { onScreen: true }],
      // Only the person's Retry records an ended Master pass again: not an assistant tool.
      // A temporary conversation's own operations. The route names the conversation; create and turn have route tests of their own.
      ["GET", "/sessions/:sessionId/temporary-conversations", "temporary-conversation.list", "listTemporaryConversations", {}],
      ["GET", "/sessions/:sessionId/temporary-conversations/:conversationId", "temporary-conversation.read", "readTemporaryConversation", { messageLimit: 5 }],
      ["PATCH", "/sessions/:sessionId/temporary-conversations/:conversationId", "temporary-conversation.update", "updateTemporaryConversation", { conversationId: "forged-conversation", sessionId: "forged-session", presentation: { title: "Investigate" } }],
      ["POST", "/sessions/:sessionId/temporary-conversations/:conversationId/stop", "temporary-conversation.stop", "stopTemporaryConversation", { conversationId: "forged-conversation", sessionId: "forged-session", runId: "turn-1" }],
      ["DELETE", "/sessions/:sessionId/temporary-conversations/:conversationId", "temporary-conversation.delete", "deleteTemporaryConversation", {}]
    ];
    for (const [prefix, suffix, read, close, write] of [
      ["output-terminal", "/sessions/:sessionId/output-runs/:terminalSessionId/terminal", "readOutputTargetTerminal", "closeOutputTargetTerminal"],
      ["agent-terminal", "/sessions/:sessionId/agent-terminal/:terminalSessionId", "readAgentTerminal", "closeAgentTerminal", "writeAgentTerminal"],
      ["global-terminal", "/codex-terminal/:terminalSessionId", "readGlobalCodexTerminal", "closeGlobalCodexTerminal", "writeGlobalCodexTerminal"]
    ]) {
      cases.push(["GET", suffix, `${prefix}.read`, read, {}], ["DELETE", suffix, `${prefix}.close`, close, {}]);
      if (write) cases.push(
        ["GET", `${suffix}/control/snapshot`, `${prefix}.control.snapshot`, read, {}],
        ["GET", `${suffix}/control/quiet`, `${prefix}.control.snapshot`, read, {}],
        ["POST", `${suffix}/control/check-text`, `${prefix}.control.check-text`, read, { text: "ready" }],
        ["POST", `${suffix}/control/text`, `${prefix}.control.text`, write, { text: " echo hello\r\n", attachmentIds: ["attachment-1"], originId: "tab:owner" }],
        ["POST", `${suffix}/control/key`, `${prefix}.control.key`, write, { key: "ctrl-c" }]
      );
    }
    const terminals = Object.fromEntries(cases.map(([, , , method]) => [method, async (...args) => {
      const context = currentProjectRequestContext();
      calls.push({ method, args, project: context.slug, actor: context.vibe64User });
      return { ok: true, id: "terminal-1", output: "ready", status: "running", lastOutputAt: new Date(0).toISOString() };
    }]));
    Object.assign(terminals, createTerminalControls({
      readAgentScreen: (...args) => terminals.readAgentTerminal(...args),
      writeAgentInput: (...args) => terminals.writeAgentTerminal(...args),
      readGlobalScreen: (...args) => terminals.readGlobalCodexTerminal(...args),
      writeGlobalInput: (...args) => terminals.writeGlobalCodexTerminal(...args)
    }));
    const actions = catalogue(terminals, projectContext, { resolveUser: async () => owner,
      async authorizeProject() { if (!allowed) throw Object.assign(new Error("Access revoked"), { statusCode: 403 }); }
    });
    const app = testRouteApp();
    registerRoutes(app.http, { localhostCheckBypassed: true, fastify: { get() {} }, projectContext, routeRelativePath: "vibe64", routeSurface: "app", terminals, uploads: { readSingleMultipartFile() {} } });
    assert.deepEqual(actions.listDefinitions().map(({ id }) => id).sort(), [
      "agent-attachment.delete", "agent-attachment.read", "agent-attachment.renew", "agent-attachment.upload", "agent-goal.canonical.read",
      "agent-goal.canonical.update", "agent-goal.read", "agent-goal.update", "agent-plan-usage.read",
      "agent-session.prepare", "agent-terminal.close", "agent-terminal.control.check-text",
      "agent-terminal.control.key", "agent-terminal.control.snapshot", "agent-terminal.control.text", "agent-terminal.read",
      "agent-terminal.start", "global-terminal.close", "global-terminal.control.check-text", "global-terminal.control.key",
      "global-terminal.control.snapshot", "global-terminal.control.text", "global-terminal.read", "global-terminal.start",
      "global-terminal.status", "main-goal.block", "main-goal.pause", "main-goal.resume", "output-result.read",
      "output-target.open", "output-target.start", "output-target.stop", "output-terminal.close",
      "output-terminal.read", "outputs.read", "pass-files.decide", "pass-recommendation.change", "pass-run.abandon", "passes.read", "preview-diagnostics.record", "preview-identity.select",
      "project-runtime.close", "project-runtime.open", "prompt-hints.cancel", "prompt-hints.generate", "read-coverage.read",
      "temporary-conversation.create", "temporary-conversation.delete", "temporary-conversation.list", "temporary-conversation.read",
      "temporary-conversation.stop", "temporary-conversation.turn.start", "temporary-conversation.update",
      "work-plan-queue.move", "work-plan-queue.read", "work-plan-queue.remove", "work-plan-queue.resume",
      "work-plan.archive", "work-plan.read", "work-plan.restore"
    ].map((operation) => `vibe64.terminals.${operation}`));
    for (const [method, suffix, operation, serviceMethod, data] of cases) {
      const actionId = `vibe64.terminals.${operation}`;
      const route = findRegisteredRoute(app, { method, path: `${apiRouteBase}/vibe64${suffix}` });
      assert.ok(route, suffix);
      let actionInput;
      const request = { headers: { host: "owner.example.test", "x-forwarded-proto": "https" },
        params: routeProjectParams({ sessionId: "session-1", terminalSessionId: "terminal-1", conversationId: "temporary-1" }),
        input: { [method === "GET" ? "query" : "body"]: data },
        executeAction({ actionId: actualId, input }) {
          assert.equal(actualId, actionId);
          assert.equal(Object.hasOwn(input, "vibe64User"), false);
          actionInput = input;
          return actions.execute({ actionId, input, context: { channel: "api", surface: "app", requestMeta: { request } } });
        }
      };
      const reply = testReply();
      await route.handler(request, reply);
      assert.equal(reply.payload.ok, true, operation);
      // The request names https itself, from no proxy the server trusts: a Preview is routed by the scheme and Host the
      // request arrived with (security pass, 24 Dec 2026).
      if (operation === "outputs.read" || operation === "preview-identity.select") {
        assert.equal(actionInput.publicProtocol, "http", operation);
        assert.equal(actionInput.publicHost, "owner.example.test", operation);
      }
      const fromHttp = calls.at(-1);
      assert.equal(fromHttp.method, serviceMethod);
      assert.equal(fromHttp.actor, owner);
      assert.equal(fromHttp.project, slug);
      // Every global Codex terminal operation but its status checks the person's Codex access, so each gets who asked.
      if (operation.startsWith("global-terminal.") && operation !== "global-terminal.status") {
        assert.equal(fromHttp.args.at(-1)?.vibe64User, owner, operation);
      }
      const execute =(input = { ...actionInput, projectSlug: slug }) => actions.execute({ actionId, input, context: { channel: "automation", surface: "app" } });
      await execute();
      assert.equal(fromHttp.args[1]?.requestedBy, operation === "output-target.start" ? "http" : undefined, operation);
      assert.deepEqual(calls.at(-1), assistantCallFor(fromHttp), operation);
      if (operation.endsWith("control.text") || operation.endsWith("control.key")) {
        const [text, options] = fromHttp.args.slice(-2);
        assert.equal(text, operation.endsWith("control.text") ? data.text : "\u0003");
        assert.equal(options.trackGitActor, true);
        assert.equal(options.vibe64User, owner);
      }
      if (operation === "agent-goal.update") {
        assert.equal(fromHttp.args[1].objective, data.objective);
        assert.equal(fromHttp.args[1].createdAt, data.createdAt);
      }
      if (operation === "agent-terminal.start") {
        assert.deepEqual(fromHttp.args[1].size, { cols: 80, rows: 24 });
        assert.equal(fromHttp.args[1].vibe64User, owner);
      }
      // The page says which session it shows, which goes first among those a restart left at work.
      if (operation === "agent-session.prepare") assert.equal(fromHttp.args[1].onScreen, true);
      // The address names the session and the conversation: a body's own copy of either never moves the action elsewhere.
      if (operation.startsWith("temporary-conversation.")) {
        assert.equal(fromHttp.args[0], "session-1", operation);
        if (operation !== "temporary-conversation.list") assert.equal(fromHttp.args[1].conversationId, "temporary-1", operation);
      }
      assert.equal(actions.getDefinition(actionId).input.mode, "create");
      assert.equal(actions.getDefinition(actionId).extensions.assistant.exclude === true,
        !["agent-goal.read", "agent-plan-usage.read", "project-runtime.close", "work-plan.read", "work-plan.archive", "work-plan.restore", "outputs.read", "output-target.start", "output-target.stop", "output-terminal.read", "output-terminal.close",
          "temporary-conversation.list", "temporary-conversation.read", "temporary-conversation.update", "temporary-conversation.stop", "temporary-conversation.delete"].includes(operation));
      const count = calls.length;
      allowed = false;
      await assert.rejects(route.handler(request, reply), { statusCode: 403 });
      await assert.rejects(execute(), { statusCode: 403 });
      allowed = true;
      await assert.rejects(execute({ ...actionInput, projectSlug: slug, vibe64User: { role: "owner" } }), { code: "ACTION_VALIDATION_FAILED" });
      assert.equal(calls.length, count);
    }
    const count = calls.length;
    for (const [operation, input] of [
      ["work-plan.restore", { sessionId: "session-1" }],
      ["read-coverage.read", { sessionId: "session-1" }],
      ["work-plan.restore", { sessionId: "session-1", archiveId: "../current" }],
      ["work-plan.restore", { sessionId: "session-1", archiveId: "a".repeat(64), archiveCurrent: true }],
      ["agent-goal.update", { sessionId: "session-1" }], ["agent-goal.update", { sessionId: "session-1", action: "complete" }],
      ["agent-goal.update", { sessionId: "session-1", action: "set", tokenBudget: 0 }],
      ["agent-terminal.start", { sessionId: "session-1", size: { command: "whoami" } }],
      ["agent-terminal.start", { sessionId: "session-1", size: { rows: -1 } }],
      ["agent-session.prepare", { sessionId: "session-1", runtime: {} }],
      ["agent-session.prepare", { sessionId: "session-1", onScreen: "sometimes" }],
      ["agent-terminal.read", { terminalSessionId: "terminal-1" }],
      ["agent-terminal.read", { sessionId: "", terminalSessionId: "terminal-1" }],
      ["global-terminal.control.text", { terminalSessionId: "terminal-1" }],
      ["global-terminal.control.key", { terminalSessionId: "terminal-1", key: "rm -rf" }],
      ["global-terminal.control.text", { terminalSessionId: "terminal-1", text: "hi", trackGitActor: false }],
      ["output-target.start", { sessionId: "session-1" }],
      ["pass-recommendation.change", { sessionId: "session-1", passId: "quality-pass", action: "run" }],
      ["pass-recommendation.change", { sessionId: "session-1", passId: "../quality", action: "snooze" }]
    ]) await assert.rejects(actions.execute({ actionId: `vibe64.terminals.${operation}`, input: { ...input, projectSlug: slug }, context: { channel: "automation", surface: "app" } }), { code: "ACTION_VALIDATION_FAILED" }, operation);
    assert.equal(calls.length, count);
    assert.equal(currentProjectRequestContext(), null);
  });
});

test("Colleague reads a Main goal and closes a project on request, but never changes a goal", () => {
  const definitions = new Map(createTerminalActions({ terminals: {} }).map(definition => [definition.id, definition]));
  // Reading changes nothing, and Colleague sends the person to the controls that do (the Goal menu, or Continue above
  // the message box for a waiting goal).
  const goalRead = /Reading changes nothing\..*You cannot set, pause, resume or cancel a goal: tell the person which control to use.*Continue above the message box/su;
  for (const [operation, pattern] of [["agent-goal.read", goalRead], ["project-runtime.close", /when the person asks.*kept/su]]) {
    const { assistant } = definitions.get(`vibe64.terminals.${operation}`).extensions;
    assert.equal(assistant.exclude, undefined, operation);
    assert.match(assistant.description, pattern, operation);
  }
  assert.equal(definitions.get("vibe64.terminals.agent-goal.read").kind, "query");
  assert.equal(definitions.get("vibe64.terminals.agent-goal.update").extensions.assistant.exclude, true);
});

test("Colleague's temporary-chat tools offer every routing choice with the team-member and repair limits", () => {
  const definitions = new Map(createTerminalActions({ terminals: {} }).map(definition => [definition.id, definition]));
  for (const operation of ["create", "update"]) {
    const { description } = definitions.get(`vibe64.terminals.temporary-conversation.${operation}`).extensions.assistant;
    for (const pattern of [/\bfix\b.*Fix it with AI/su, /custom.*override.*never invent/su, /Senior and Junior are the workspace owner's only/u, /Auto is Main chat only/u]) {
      assert.match(description, pattern, operation);
    }
  }
  assert.match(definitions.get("vibe64.terminals.temporary-conversation.update").extensions.assistant.description, /started by Fix it with AI accepts only fix or custom/u);
  const create = definitions.get("vibe64.terminals.temporary-conversation.create").extensions.assistant.description;
  assert.match(create, /team member's uses fix/u);
  // The person's own chat is a temporary conversation; work Colleague runs for them is an AI task.
  assert.match(create, /only when the user asks for a temporary chat of their own.*AI task of kind colleague/su);
  assert.equal(definitions.get("vibe64.terminals.temporary-conversation.delete").extensions.assistant.exclude, undefined);
});

test("output and attachment action downloads stream exact bytes and close their handles", async () => {
  await withRouteProject(async ({ apiRouteBase, apiBase, projectContext, slug }) => {
    const root = await mkdtemp(path.join(tmpdir(), "vibe64-terminal-download-"));
    const server = Fastify();
    let allowed = true;
    const handles = [];
    const bytes = Buffer.alloc(2 * 1024 * 1024, 171);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const fileName = "résultat.bin";
    await writeFile(path.join(root, "content"), bytes);
    const read = async (sessionId, id) => {
      assert.equal(sessionId, "session-1");
      assert.equal(id, "result-1");
      assert.equal(currentProjectRequestContext().slug, slug);
      const fileHandle = await open(path.join(root, "content"), "r");
      handles.push({ fileHandle, closed: once(fileHandle, "close") });
      return { fileHandle, result: { sha256: hash, name: fileName, size: bytes.length, mediaType: "application/octet-stream" },
        attachment: { fileName, contentType: "application/octet-stream" } };
    };
    const terminals = { readOutputResult: read, readAgentAttachment: read };
    const actions = catalogue(terminals, projectContext, { async authorizeProject() {
      if (!allowed) throw Object.assign(new Error("Access revoked"), { statusCode: 403 });
    } });
    const app = testRouteApp();
    registerRoutes(app.http, { localhostCheckBypassed: true, fastify: { get() {} }, projectContext, routeRelativePath: "vibe64", routeSurface: "app", terminals, uploads: { readSingleMultipartFile() {} } });
    server.addHook("onRequest", async (request) => {
      request.executeAction = ({ actionId, input }) => actions.execute({ actionId, input, context: { channel: "api", surface: "app", requestMeta: { request } } });
    });
    for (const suffix of ["output-results/:resultId", "agent-attachments/:attachmentId"]) {
      const route = findRegisteredRoute(app, { method: "GET", path: `${apiRouteBase}/vibe64/sessions/:sessionId/${suffix}` });
      server.get(route.path, route.handler);
    }
    try {
      const origin = await server.listen({ host: "127.0.0.1", port: 0 });
      for (const suffix of ["output-results", "agent-attachments"]) {
        const url = `${origin}${apiBase}/vibe64/sessions/session-1/${suffix}/result-1`;
        const response = await fetch(url);
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.equal(response.headers.get("x-content-type-options"), "nosniff");
        assert.match(response.headers.get("content-disposition"), /r%C3%A9sultat.bin/u);
        if (suffix === "output-results") assert.equal(response.headers.get("digest"), `sha-256=${Buffer.from(hash, "hex").toString("base64")}`);
        else assert.match(response.headers.get("content-security-policy"), /sandbox/u);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
        await handles.at(-1).closed;
        assert.equal(handles.at(-1).fileHandle.fd, -1);
        const count = handles.length;
        allowed = false;
        const denied = await fetch(url);
        assert.equal(denied.status, 403);
        await denied.text();
        await assert.rejects(actions.execute({ actionId: `vibe64.terminals.${suffix === "output-results" ? "output-result" : "agent-attachment"}.read`,
          input: { projectSlug: slug, sessionId: "session-1", [suffix === "output-results" ? "resultId" : "attachmentId"]: "result-1" },
          context: { channel: "automation", surface: "app" } }), { statusCode: 403 });
        assert.equal(handles.length, count);
        allowed = true;
      }
    } finally {
      await server.close();
      await Promise.all(handles.map(({ fileHandle }) => fileHandle.close()));
      await rm(root, { recursive: true, force: true });
    }
  });
});

test("canonical Main goals reuse internal terminal actions with fresh authority and fixed service representation", async () => {
  await withRouteProject(async ({ projectContext, slug }) => {
    const actor = { username: "goal-owner", role: "owner" };
    let user = actor;
    let allowed = true;
    const calls = [];
    const goal = { status: "available", goal: { id: "opaque-goal", objective: "Keep the product objective", status: "paused" },
      target: { segmentId: "retained-goal", capabilities: { goals: true, goalBudgets: false,
        goalCommands: { pause: { delivery: "control", interruptsTurn: true } } } } };
    const rejected = { ok: false, code: "vibe64_goal_explicit_mode_required", error: "Choose Senior or Junior." };
    const terminals = {
      openBrowserConversation() { assert.fail("Goal actions must use the original product service policy."); },
      async readCanonicalAgentGoal(...args) { calls.push({ method: "read", args, project: currentProjectRequestContext()?.slug }); return goal; },
      async updateCanonicalAgentGoal(...args) { calls.push({ method: "update", args, project: currentProjectRequestContext()?.slug }); return rejected; }
    };
    const actions = catalogue(terminals, projectContext, {
      resolveUser: async () => user,
      async authorizeProject() { if (!allowed) throw Object.assign(new Error("Access revoked"), { statusCode: 403 }); }
    });
    actions.register({ contributorId: "goal-context", domain: "sessions",
      actions: createSessionActions({ sessions: withMainChatOperations({}) }).filter(definition => definition.id === ACTION_READ_CONVERSATION_CONTEXT)
        .map(definition => ({ surfaces: ["app"], ...definition })) });
    const facade = await createMainBrowserConversations({ actions, terminals }).open({
      id: mainConversationId({ projectSlug: slug, sessionId: "session-1" }), context: { channel: "internal", surface: "app" }
    });
    assert.deepEqual(await facade.readGoal(), goal);
    assert.deepEqual(calls[0], { method: "read", args: ["session-1", { sessionId: "session-1", vibe64User: actor }], project: slug });
    const input = { action: "set", expectedSegmentId: null, expectedGoalId: null,
      messageId: "goal-one", objective: "Finish the requested work", tokenBudget: 1000 };
    assert.deepEqual(await facade.updateGoal(input), rejected, "original pre-admission failures are returned without manufacturing a goal or receipt");
    assert.deepEqual(calls[1], { method: "update", args: ["session-1", { ...input, sessionId: "session-1", vibe64User: actor }], project: slug });
    for (const actionId of [ACTION_READ_CANONICAL_AGENT_GOAL, ACTION_UPDATE_CANONICAL_AGENT_GOAL]) {
      const definition = actions.getDefinition(actionId);
      assert.deepEqual(definition.channels, ["internal"]);
      assert.equal(Object.hasOwn(definition, "idempotency"), false);
      assert.equal(definition.extensions.assistant.exclude, true);
      await assert.rejects(actions.execute({ actionId,
        input: { sessionId: "session-1", projectSlug: slug, ...(actionId === ACTION_UPDATE_CANONICAL_AGENT_GOAL ? input : {}) },
        context: { channel: "api", surface: "app" } }), { code: "ACTION_CHANNEL_FORBIDDEN" });
    }
    const count = calls.length;
    for (const extra of [
      { canonical: true }, { canonicalGoal: true }, { onGoalResult: "forged" },
      { threadId: "native-thread" }, { createdAt: 123.456 }, { host: {} }, { runtime: {} },
      { vibe64User: { role: "owner" } }, { attachments: [{ path: "/private/input" }] }
    ]) await assert.rejects(facade.updateGoal({ ...input, ...extra }), { code: "ACTION_VALIDATION_FAILED" });
    for (const malformed of [{ ...input, expectedSegmentId: "" }, { ...input, tokenBudget: 0 }]) {
      await assert.rejects(facade.updateGoal(malformed), { code: "ACTION_VALIDATION_FAILED" });
    }
    assert.equal(calls.length, count);
    allowed = false;
    await assert.rejects(facade.readGoal(), { statusCode: 403 });
    await assert.rejects(facade.updateGoal(input), { statusCode: 403 });
    allowed = true;
    user = { username: "another-owner", role: "owner" };
    await assert.rejects(facade.readGoal(), { code: "conversation_forbidden" });
    assert.equal(calls.length, count, "revoked or changed actors cannot reach the retained goal service");
  });
});

test("a Preview frame that left the app for the editor's site is recorded with what sent it there", () => {
  const entries = [];
  const record = createPreviewDiagnosticRecorder({ logger: { warn: entry => entries.push(entry) } });
  const scope = { projectSlug: "gym", sessionId: "session-1" };
  assert.equal(record({ enabled: true, event: "frame.left-preview", timestamp: "2026-11-10T00:35:58Z",
    frameUrl: "https://studio.example/?tab=launcher", referrer: "https://preview.example/auth/login?returnTo=%2F",
    navigationType: "back_forward", frameRequestId: 4 }, scope).recorded, true);
  assert.equal(entries[0].stage, "frame.left-preview");
  assert.equal(entries[0].frameUrl, "https://studio.example/");
  assert.equal(entries[0].referrer, "https://preview.example/auth/login");
  assert.equal(entries[0].navigationType, "back_forward");
  record({ enabled: true, event: "frame.left-preview", navigationType: "<script>" }, scope);
  assert.equal(entries[1].navigationType, "");
});

test("opt-in Preview diagnostics retain module identity without credentials and cap the private log", () => {
  const entries = [];
  let time = 60_000;
  const record = createPreviewDiagnosticRecorder({ logger: { warn: entry => entries.push(entry) }, now: () => time });
  const scope = { projectSlug: "books", sessionId: "session-1" };
  const input = { enabled: true, event: "resource.failed", timestamp: "2026-10-16T03:14:00Z",
    resourceKind: "script", resourceUrl: "https://user:password@preview.example/src/jobs.js?token=secret#private",
    frameUrl: "https://preview.example/jobs?session=secret", retryCount: 1, willRetry: true,
    headers: { authorization: "secret" }, body: "private", sessionId: "forged", projectSlug: "forged" };
  assert.equal(record({ ...input, enabled: false }, scope).recorded, false);
  assert.equal(record({ ...input, event: "arbitrary-event" }, scope).recorded, false);
  assert.equal(record(input, scope).recorded, true);
  assert.equal(entries[0].resourceUrl, "https://preview.example/src/jobs.js");
  assert.equal(entries[0].frameUrl, "https://preview.example/jobs");
  assert.equal(entries[0].sessionId, "session-1");
  assert.equal(entries[0].observedAt, "2026-10-16T03:14:00.000Z");
  assert.doesNotMatch(JSON.stringify(entries), /secret|password|private|forged/u);
  for (let i = 1; i < 120; i += 1) record(input, scope);
  assert.equal(record(input, scope).limited, true);
  assert.equal(entries.length, 120);
  time += 60_000;
  assert.equal(record({ ...input, resourceUrl: "data:text/plain,secret", frameUrl: "bad?secret", timestamp: "bad" }, scope).recorded, true);
  assert.equal(entries.at(-1).resourceUrl, "");
  assert.equal(entries.at(-1).frameUrl, "");
  assert.equal(entries.at(-1).observedAt, null);
});
