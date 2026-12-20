import assert from "node:assert/strict";
import test from "node:test";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { createServiceToolCatalog } from "@jskit-ai/assistant-core/server";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { currentProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { createSessionActions } from "../../packages/vibe64-sessions/src/server/sessionActions.js";
import { registerRoutes } from "../../packages/vibe64-sessions/src/server/registerRoutes.js";
import { findRegisteredRoute, routeProjectParams, testReply, testRouteApp, withRouteProject } from "./vibe64RouteTestHelpers.js";

test("work tools retain exact review identities and project authority through HTTP and native discovery", async () => {
  await withRouteProject(async ({ apiRouteBase, projectContext, slug }) => {
    const actor = { username: "owner", role: "owner" };
    let allowed = true;
    const calls = [];
    const destination = { sessionId: "session-1", mode: "local_source", repository: "/a local project", branch: "main" };
    const historyReview = Object.fromEntries(["baseCommit", "canonicalCommit", "sessionHead", "worktreeTree"].map((key, i) => [key, String(i).repeat(40)]));
    const native = { ok: true, sessionId: "session-1", unsaved: true, updateAvailable: true, ahead: 1, behind: 2,
      destination: { ...destination, private: "private-destination" }, historyReview: { ...historyReview, private: "private-history" },
      changedPaths: Array.from({ length: 45 }, (_, i) => `file-${i}`), worktreePath: "/private/worktree", canonicalSource: { repository: "private-native-remote" },
      operation: { status: "ready", operationId: "save-1", events: [{ text: "private-log" }] },
      updateOperation: { status: "failed", code: "update-conflict", error: "Resolve the conflict first.",
        conflictRecovery: { reviewId: "review-1", private: "private-checkpoint" } },
      cacheMaintenance: { status: "retryable", retryable: true, message: "The work was saved; its clone cache needs refresh.", private: "private-cache" } };
    // The Save and Update buttons' routes run the same Save and Update through the action that answers once it
    // starts (httpName); the tools wait for its outcome.
    const cases = [
      ["GET", "/work", "work.inspect", "inspectSessionWork", {}],
      ["POST", "/save", "work.save", "saveSessionWork", { destinationReview: destination }, "work.save.start", "startSessionSave"],
      ["POST", "/updates/check", "updates.check", "checkSessionUpdates", { force: true }],
      ["POST", "/updates/apply", "updates.apply", "updateSessionWork", { historyReview, reviewedConflictId: "review-1",
        requestId: "11111111-1111-4111-8111-111111111111", fromBranch: " feature/rooms " }, "updates.start", "startSessionUpdate"]
    ];
    const operations = cases.flatMap(([, , , name, , , httpOperation]) => [name, httpOperation]).filter(Boolean);
    const sessions = Object.fromEntries(operations.map(operation => [operation, async (...args) => {
      const context = currentProjectRequestContext();
      // Save and inspect also receive their caller's action context; HTTP and
      // tool calls differ only in channel, so compare the operation inputs.
      calls.push({ args: args.filter(arg => !arg?.requestMeta), actor: context.vibe64User, operation, project: context.slug });
      return native;
    }]));
    const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
    actions.register({ contributorId: "work", domain: "sessions", actions: createSessionActions({ sessions }).map(action => ({
      channels: ["api", "automation"], surfaces: ["app"], ...action
    })) });
    registerVibe64ActionContext(actions, { projectContext, resolveUser: async () => actor,
      authorizeProject() { if (!allowed) throw Object.assign(new Error("Project access revoked"), { statusCode: 403 }); } });
    const catalog = createServiceToolCatalog(actions, { maxDirectTools: 100 });
    const context = { channel: "automation", surface: "app" };
    const toolSet = catalog.resolveToolSet(context);
    const app = testRouteApp();
    registerRoutes(app.http, { localhostCheckBypassed: true, projectContext, routeRelativePath: "vibe64", routeSurface: "app" });
    for (const [method, suffix, name, toolOperation, body, httpName = name, httpOperation = toolOperation] of cases) {
      const actionId = `vibe64.sessions.${name}`;
      const httpActionId = `vibe64.sessions.${httpName}`;
      const tool = toolSet.tools.find(item => item.actionId === actionId);
      // Save is the person's: an assistant asks for it with a confirmation card, and only the person's Confirm runs it.
      if (name === "work.save") assert.equal(tool, undefined, "Save is no assistant tool");
      else assert.ok(tool, actionId);
      const parameters = tool && catalog.toOpenAiToolSchema(tool).function.parameters;
      assert.ok(!tool || parameters.required.includes("sessionId"));
      assert.equal(Object.hasOwn(parameters?.properties || {}, "vibe64User"), false);
      const route = findRegisteredRoute(app, { method, path: `${apiRouteBase}/vibe64/sessions/:sessionId${suffix}` });
      const request = { params: routeProjectParams({ sessionId: "session-1" }), input: { body },
        executeAction({ actionId: actual, input }) {
          assert.equal(actual, httpActionId);
          return actions.execute({ actionId: actual, input, context: { channel: "api", surface: "app", requestMeta: { request } } });
        } };
      const reply = testReply();
      await route.handler(request, reply);
      assert.equal(reply.payload, native, "HTTP retains its full result");
      const { operation: httpCalled, ...httpCall } = calls.at(-1);
      assert.equal(httpCalled, httpOperation);
      // Bring in a branch: the branch to merge reaches the Update, trimmed.
      if (name === "updates.apply") assert.equal(httpCall.args[1].fromBranch, "feature/rooms");
      if (!tool) continue;
      const execute = (patch = {}) => catalog.executeToolCall({ toolName: tool.name, toolSet, context,
        argumentsText: JSON.stringify({ projectSlug: slug, sessionId: "session-1", ...body, ...patch }) });
      const result = await execute();
      assert.equal(result.ok, true, JSON.stringify(result));
      const { operation: toolCalled, ...toolCall } = calls.at(-1);
      assert.equal(toolCalled, toolOperation);
      assert.deepEqual(toolCall, httpCall);
      assert.equal(httpCall.actor, actor);
      assert.equal(httpCall.project, slug);
      assert.deepEqual(result.result.destination, destination);
      assert.deepEqual(result.result.historyReview, historyReview);
      assert.equal(result.result.changedPathCount, 45);
      assert.equal(result.result.changedPaths.length, 40);
      assert.equal(result.result.changedPathsTruncated, true);
      assert.equal(result.result.updateOperation.conflictReviewId, "review-1");
      assert.deepEqual(result.result.repositoryProblem, { code: "update-conflict", failedAt: "", label: "Repository needs help",
        message: "Resolve the conflict first.", nextStep: "Choose Fix it with AI on the Update notice, or fix the cause and update again.",
        operation: "update", status: "failed" });
      assert.equal(result.result.cacheMaintenance.retryable, true);
      assert.equal(JSON.stringify(result).includes("private"), false);
      const count = calls.length;
      allowed = false;
      assert.equal((await execute()).ok, false, "cached discovery cannot bypass revoked access");
      allowed = true;
      assert.equal((await execute({ vibe64User: { username: "invented", role: "owner" } })).ok, false);
      assert.equal((await execute({ sessionId: "" })).ok, false);
      if (name === "updates.apply") assert.equal((await execute({ historyReview: { baseCommit: "0".repeat(40) } })).ok, false);
      assert.equal(calls.length, count, "invalid or unauthorized inputs never reach the service");
    }
  });
});
