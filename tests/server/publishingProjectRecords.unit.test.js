import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import Fastify from "fastify";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { silentLogger } from "@jskit-ai/kernel/server/runtime/logger";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";

import { createPublishingActions } from "../../packages/vibe64-publishing/src/server/publishingActions.js";
import { registerRoutes } from "../../packages/vibe64-publishing/src/server/registerRoutes.js";
import { createPublishingService } from "../../packages/vibe64-publishing/src/server/service.js";
import { createReleaseHistoryStore } from "../../packages/vibe64-publishing/src/server/state/releaseHistoryStore.js";
import { findRegisteredRoute, testRouteApp, withRouteProject } from "./vibe64RouteTestHelpers.js";

const owner = { username: "local", role: "owner" };

// A project's publishing records (its targets, with the account and registry each publishes with, the person's
// confirmations, the release history and the built artifacts) were in <runtime root>/publishing, which every session's
// AI writes as the editor's own account: it could point a target's registry at its own server and have the person's
// token sent there. They are in the project's private folder of the editor's private state, and a copy a session
// leaves in the old place is never read.
test("a project's publishing records are in the editor's private state, and a copy in the project's state is never read", async () => {
  await withRouteProject(async ({ apiBase, apiRouteBase, projectContext, slug }) => {
    const systemRoot = path.join(projectContext.projectsRoot, ".state");
    const runtimeRoot = path.join(systemRoot, "projects", slug);
    let clock = Date.parse("2026-12-03T10:00:00.000Z");
    const now = () => new Date(clock += 60_000).toISOString();
    const planted = createReleaseHistoryStore({ runtimeRoot: path.join(runtimeRoot, "publishing"), now, logger: silentLogger });
    await planted.create({ kind: "dry-run", status: "succeeded" });
    const kept = createReleaseHistoryStore({ runtimeRoot: path.join(systemRoot, "editor-private", "projects", slug, "publishing"), now, logger: silentLogger });
    const keptIds = [];
    for (let index = 0; index < 2; index += 1) keptIds.unshift((await kept.create({ kind: "dry-run", status: "succeeded" })).id);

    const roots = Object.fromEntries(["personalRoot", "toolchainsRoot", "cacheRoot", "tempRoot"]
      .map((name) => [name, path.join(projectContext.projectsRoot, ".publishing", name)]));
    const publishing = createPublishingService({ env: {}, logger: silentLogger, project: { readCurrentProject: async () => ({}) }, roots, now,
      runCommand: async () => { throw new Error("Reading release history runs no command."); } });
    const runtimeProjectContext = { ...projectContext, async readWorkspaceProject(options) {
      const result = await projectContext.readWorkspaceProject(options);
      return { ...result, project: { ...result.project, projectRuntimeRoot: runtimeRoot } };
    } };
    const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
    actions.register({ contributorId: "publishing", domain: "publishing", actions: createPublishingActions({ publishing }) });
    registerVibe64ActionContext(actions, { projectContext: runtimeProjectContext,
      resolveUser: async ({ request }) => request?.vibe64User || owner, authorizeProject: async () => {} });
    const app = testRouteApp();
    registerRoutes(app.http, { localhostCheckBypassed: true, projectContext: runtimeProjectContext, publishing });
    const route = findRegisteredRoute(app, { method: "GET", path: `${apiRouteBase}/vibe64/publishing/releases` });
    const server = Fastify();
    server.decorateRequest("executeAction", function executeAction({ actionId, input }) {
      return actions.execute({ actionId, input, context: { channel: "api", surface: "app", requestMeta: { request: this } } });
    });
    server.addHook("preHandler", async (request) => { request.vibe64User = owner; });
    server.get(route.path, route.handler);
    try {
      const read = await server.inject({ method: "GET", url: `${apiBase}/vibe64/publishing/releases` });
      assert.equal(read.statusCode, 200, read.body);
      assert.deepEqual(read.json().releases.map(({ id }) => id), keptIds);
    } finally {
      await server.close();
    }
  });
});
