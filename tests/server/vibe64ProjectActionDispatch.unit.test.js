import assert from "node:assert/strict";
import test from "node:test";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";
import { currentProjectRequestContext } from "@local/vibe64-core/server/projectRequestContext";
import { createProjectActions } from "../../packages/vibe64-project/src/server/projectActions.js";
import { registerRoutes } from "../../packages/vibe64-project/src/server/registerRoutes.js";
import { findRegisteredRoute, routeProjectParams, testReply, testRouteApp, withRouteProject } from "./vibe64RouteTestHelpers.js";

test("all project HTTP operations share canonical actions and current authority with automation", async () => {
  await withRouteProject(async ({ apiRouteBase, projectContext, slug }) => {
    const owner = { username: "owner", role: "owner" };
    let user = owner;
    let allowed = true;
    const calls = [];
    const events = [];
    const review = { repository: "example/project", number: 42, headBranch: "work", headCommit: "a".repeat(40), baseBranch: "main", baseCommit: "b".repeat(40), headRepository: "example/project" };
    const cases = [
      ["GET", "/repository/remote", "repository.remote.read", "repositoryRemote", {}],
      ["GET", "/repository/branches", "repository.branches.read", "repositoryBranches", { name: "feature/search", offset: 0, limit: 10 }],
      ["GET", "/repository/branches/overview", "repository.branches.overview", "repositoryBranchesOverview", { base: "main", search: "feature", offset: 20, limit: 20 }],
      ["GET", "/repository/branches/compare", "repository.branches.compare", "repositoryBranchCompare", { branch: "feature/search", base: "main" }],
      ["PUT", "/repository/workflow", "repository.workflow.save", "saveRepositoryWorkflow", { requirePullRequest: true }],
      ["POST", "/repository/remote", "repository.remote", "repositoryRemote", { action: "pull", review: { head: "reviewed-head" }, merge: false }],
      ["GET", "/issues", "issues.list", "listGithubIssues", { state: "all", search: "layout", cursor: null, labels: ["bug", "help wanted"] }],
      ["POST", "/issues", "issues.create", "createGithubIssue", { title: "Report", body: "A description", labels: ["bug"] }],
      ["GET", "/issue-labels", "issues.labels", "listGithubIssueLabels", { search: "bug", offset: 20, limit: 20 }],
      ["POST", "/issue-labels", "issues.create-label", "createGithubIssueLabel", { name: "Review", color: "aabbcc" }],
      ["GET", "/issue-mentions", "issues.mentions", "listGithubIssueMentions", { number: "42", search: "author", offset: 0, limit: 10 }],
      ["PUT", "/issues/:number/labels", "issues.set-labels", "updateGithubIssueLabels", { labels: [], labelMode: "replace" }],
      ["GET", "/issues/:number", "issues.read", "readGithubIssue", { cursor: "older-comments" }],
      ["POST", "/issues/:number/comments", "issues.comment", "commentOnGithubIssue", { body: "Exact comment\n", originId: "browser" }],
      ["PATCH", "/issues/:number", "issues.state", "updateGithubIssueState", { state: "closed" }],
      ["PUT", "/issues/:number", "issues.edit", "editGithubIssue", { title: "New title", body: "" }],
      ["PATCH", "/issues/:number/comments/:commentId", "issues.edit-comment", "editGithubIssueComment", { body: "Revised comment" }],
      ["GET", "/pull-requests", "pull-requests.list", "listGithubPullRequests", { state: "merged", search: "layout", cursor: null }],
      ["GET", "/pull-requests/:number", "pull-requests.read", "readGithubPullRequest", {}],
      ["POST", "/pull-requests/:number/ready", "pull-requests.ready", "markGithubPullRequestReady", { review }],
      ["POST", "/pull-requests/:number/update-branch", "pull-requests.update-branch", "updateGithubPullRequestBranch", { review }],
      ["POST", "/pull-requests/:number/merge", "pull-requests.merge", "mergeGithubPullRequest", { review, mergeMethod: "squash" }],
      ["GET", "/projects", "projects.list", "listProjectsFor", {}],
      ["POST", "/projects", "projects.create", "createDevelopProject", { name: "Example", slug: "example" }],
      ["POST", "/projects/select", "projects.select", "selectProjectInMode", { slug }],
      ["GET", "/onboarding", "onboarding.read", "readOnboarding", { sessionId: "session-1", templateOffset: 10, templateId: "official:jskit/public", purpose: "An invoice CLI" }],
      ["POST", "/templates/apply", "templates.apply", "applyTemplate", { sessionId: "session-1", templateId: "jskit:public" }],
      ["GET", "/env", "env.read", "readEnv", { environment: "dev", sessionId: "session-1" }],
      ["POST", "/env/reveal", "env.secret.reveal", "revealEnvSecret", { key: "API_KEY", sessionId: "session-1" }],
      ["POST", "/env/download", "env.download", "downloadEnv", { environment: "dev", sessionId: "session-1" }],
      ["PUT", "/env/user-values", "env.user-values.save", "saveEnvUserValues", { values: { ACCEPTANCE: { value: "test", secret: false } }, sessionId: "session-1" }],
      ["GET", "/settings", "settings.read", "readSettings", { sessionId: "session-1" }],
      ["PUT", "/settings/connections", "connections.save", "saveConnectedProjects", { repositories: [], revision: "revision-1", sessionId: "session-1" }],
      ["PUT", "/settings/collaboration", "collaboration.save", "saveCollaborationSettings", { experience: "comfortable", explanationStyle: "concise", responseLength: "concise", tone: "direct", requirements: "", sessionId: "session-1" }],
      ["PUT", "/settings/prompt-hints", "prompt-hints.save", "savePromptHints", { promptHints: false }],
      ["PUT", "/settings/development-database", "development-database.scope.save", "saveDevelopmentDatabaseScope", { scope: "project" }],
      ["GET", "/settings/engineering", "engineering.read", "readEngineeringSettings", { sessionId: "session-1" }],
      ["PUT", "/settings/engineering", "engineering.profile.save", "saveEngineeringProfile", { sessionId: "session-1", profile: "focused.v1" }],
      ["GET", "/preview-identities", "preview-identities.read", "readPreviewApplicationIdentities", { sessionId: "session-1" }],
      ["PUT", "/preview-identities", "preview-identities.save", "savePreviewApplicationIdentities", { identities: [], sessionId: "session-1" }],
      // Add a service: the URL names the session.
      ["GET", "/sessions/:sessionId/stack/service-choices", "stack.services.read", "readStackServiceChoices", {}],
      ["POST", "/sessions/:sessionId/stack/services", "stack.services.add", "addStackService", { kind: "redis" }]
    ];
    const project = Object.fromEntries(cases.map(([, , , method]) => [method, async (...args) => {
      const context = currentProjectRequestContext();
      calls.push({ method, args, actor: context.vibe64User, project: context.slug });
      if (["createDevelopProject", "selectProjectInMode"].includes(method)) return { ok: true, project: { slug: args[0].slug } };
      return { ok: true };
    }]));
    const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }), events: { async publish(event) { events.push(event); } } });
    actions.register({ contributorId: "project", domain: "project", actions: createProjectActions({ project }).map((action) => ({ channels: ["api", "automation"], surfaces: ["app"], ...action })) });
    registerVibe64ActionContext(actions, { projectContext, resolveUser: async () => user,
      async authorizeProject() { if (!allowed) throw Object.assign(new Error("Access revoked"), { statusCode: 403 }); }
    });
    const app = testRouteApp();
    registerRoutes(app.http, { localhostCheckBypassed: true, projectContext, routeRelativePath: "vibe64", routeSurface: "app" });
    assert.equal(app.registeredRoutes.length, cases.length);
    assert.equal(actions.listDefinitions().length, cases.length);
    // Each owner-only flag is listed here, so dropping one fails as surely as the member refusal below.
    const ownerOnly = cases.map(([, , operation]) => operation)
      .filter((operation) => actions.getDefinition(`vibe64.project.${operation}`).extensions.vibe64.ownerRequired);
    assert.deepEqual(ownerOnly, [
      "repository.workflow.save", "projects.create", "env.secret.reveal", "env.download",
      "connections.save", "collaboration.save", "prompt-hints.save", "development-database.scope.save"
    ]);
    for (const [method, suffix, operation, serviceMethod, data] of cases) {
      const actionId = `vibe64.project.${operation}`;
      const route = findRegisteredRoute(app, { method, path: `${apiRouteBase}/vibe64${suffix}` });
      let actionInput;
      const request = { params: routeProjectParams({ number: "42", commentId: "IC_actual", sessionId: "session-1" }), input: { [method === "GET" ? "query" : "body"]: data },
        executeAction({ actionId: actualId, input }) {
          assert.equal(actualId, actionId);
          assert.equal(Object.hasOwn(input, "vibe64User"), false);
          actionInput = input;
          return actions.execute({ actionId, input, context: { channel: "api", surface: "app", requestMeta: { request } } });
        }
      };
      const reply = { ...testReply(), header() { return this; } };
      await route.handler(request, reply);
      assert.equal(reply.payload.ok, true, operation);
      const fromHttp = calls.at(-1);
      assert.equal(fromHttp.method, serviceMethod);
      assert.equal(fromHttp.actor, owner);
      assert.equal(fromHttp.project, slug);
      const execute = (input = { ...actionInput, projectSlug: slug }) => actions.execute({ actionId, input, context: { channel: "automation", surface: "app" } });
      await execute();
      assert.deepEqual(calls.at(-1), fromHttp, operation);
      if (actions.getDefinition(actionId).events.length) {
        assert.equal(events.at(-1).entityId, events.at(-2).entityId, operation);
        assert.deepEqual(events.at(-1).realtime, events.at(-2).realtime, operation);
        if (["projects.create", "projects.select"].includes(operation)) {
          const named = operation === "projects.create" ? "example" : slug;
          assert.equal(events.at(-1).entityId, named);
          assert.equal(events.at(-1).realtime.payload.projectSlug, named);
        }
      }
      assert.equal(actions.getDefinition(actionId).input.mode, "create");
      const count = calls.length;
      allowed = false;
      await assert.rejects(route.handler(request, reply), { statusCode: 403 });
      await assert.rejects(execute(), { statusCode: 403 });
      assert.equal(calls.length, count);
      allowed = true;
      await assert.rejects(execute({ ...actionInput, projectSlug: slug, vibe64User: { role: "owner" } }), { code: "ACTION_VALIDATION_FAILED" });
      if (ownerOnly.includes(operation)) {
        user = { username: "member", role: "member" };
        await assert.rejects(route.handler(request, reply), { code: "vibe64_owner_required", statusCode: 403 });
        await assert.rejects(execute(), { code: "vibe64_owner_required", statusCode: 403 });
        assert.equal(calls.length, count);
        user = owner;
      }
    }
    const count = calls.length;
    for (const [operation, input] of [
      ["repository.branches.read", { limit: 11 }], ["repository.branches.read", { offset: -1 }],
      ["repository.branches.read", { name: "" }], ["repository.branches.read", { selection: { name: "new" } }],
      ["repository.branches.overview", { limit: 21 }], ["repository.branches.overview", { offset: -1 }],
      ["repository.branches.overview", { base: "" }], ["repository.branches.compare", {}],
      ["repository.branches.compare", { branch: "" }], ["repository.branches.compare", { branch: "x".repeat(256) }],
      ["issues.comment", { number: 42 }], ["issues.set-labels", { number: 42 }],
      ["issues.edit", { number: 42, title: "Title only" }], ["issues.labels", { offset: -1 }],
      ["issues.mentions", { limit: 21 }], ["issues.create-label", { name: "label", color: "zzzzzz" }],
      ["issues.create", { title: "Title", labels: [{}] }], ["issues.state", { number: 42, state: "merged" }],
      ["issues.create", { title: "Title", labels: Array(101).fill("bug") }], ["issues.read", { number: Number.MAX_SAFE_INTEGER + 1 }],
      ["pull-requests.merge", { number: 42, mergeMethod: "squash" }],
      ["pull-requests.merge", { number: 42, review, mergeMethod: "force" }],
      ["pull-requests.ready", { number: 42, review: {} }],
      ["pull-requests.update-branch", { number: 42, review: { ...review, headCommit: "latest" } }],
      ["env.secret.reveal", {}], ["env.user-values.save", {}], ["prompt-hints.save", {}], ["templates.apply", { sessionId: "session-1" }],
      ["onboarding.read", {}], ["onboarding.read", { sessionId: " " }], ["onboarding.read", { sessionId: "session-1", templateOffset: -1 }],
      ["onboarding.read", { sessionId: "session-1", templateId: " " }], ["templates.apply", { sessionId: "", templateId: "starter" }],
      ["stack.services.read", {}], ["stack.services.add", { sessionId: "session-1", kind: "mongodb" }]
    ]) await assert.rejects(actions.execute({ actionId: `vibe64.project.${operation}`, input: { ...input, projectSlug: slug }, context: { channel: "automation", surface: "app" } }), { code: "ACTION_VALIDATION_FAILED" }, operation);
    assert.equal(calls.length, count);
    assert.equal(currentProjectRequestContext(), null);
  });
});

test("project select refuses a body that names another project than the one its URL authorized", async () => {
  await withRouteProject(async ({ apiRouteBase, projectContext, slug }) => {
    const owner = { username: "owner", role: "owner" };
    const authorized = [];
    const selected = [];
    const events = [];
    const project = {
      async selectProjectInMode(input) {
        selected.push({ slug: input.slug, project: currentProjectRequestContext().slug });
        return { ok: true, project: { slug: input.slug } };
      }
    };
    const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }), events: { async publish(event) { events.push(event); } } });
    actions.register({ contributorId: "project", domain: "project", actions: createProjectActions({ project })
      .filter(({ id }) => id === "vibe64.project.projects.select")
      .map((action) => ({ channels: ["api", "automation"], surfaces: ["app"], ...action })) });
    registerVibe64ActionContext(actions, { projectContext, resolveUser: async () => owner,
      async authorizeProject({ slug: requested }) { authorized.push(requested); }
    });
    const app = testRouteApp();
    registerRoutes(app.http, { localhostCheckBypassed: true, projectContext, routeRelativePath: "vibe64", routeSurface: "app" });
    const route = findRegisteredRoute(app, { method: "POST", path: `${apiRouteBase}/vibe64/projects/select` });
    const httpSelect = (body) => {
      const request = { params: routeProjectParams(), input: { body },
        executeAction({ actionId, input }) {
          return actions.execute({ actionId, input, context: { channel: "api", surface: "app", requestMeta: { request } } });
        }
      };
      return route.handler(request, { ...testReply(), header() { return this; } });
    };
    const automationSelect = (input) => actions.execute({
      actionId: "vibe64.project.projects.select", input, context: { channel: "automation", surface: "app" }
    });

    await assert.rejects(httpSelect({ slug: "other_project" }), { code: "vibe64_action_project_mismatch", statusCode: 403 });
    await assert.rejects(httpSelect({ slug: " other_project " }), { code: "vibe64_action_project_mismatch", statusCode: 403 });
    await assert.rejects(automationSelect({ projectSlug: slug, slug: "other_project" }),
      { code: "vibe64_action_project_mismatch", statusCode: 403 });
    assert.deepEqual(selected, []);
    assert.deepEqual(events, []);
    assert.equal(authorized.includes("other_project"), false);

    await httpSelect({ slug: ` ${slug} ` });
    await automationSelect({ projectSlug: slug, slug });
    assert.deepEqual(selected, [{ slug, project: slug }, { slug, project: slug }]);
    assert.deepEqual(events.map(({ entityId }) => entityId), [slug, slug]);
    assert.equal(currentProjectRequestContext(), null);
  });
});
