// DELETE .../publishing/share takes the identity of the share it stops, so a stop the Install on my phone dialog sent
// for a share it closed never ends a newer share once it reaches the server late. Without one it stops whatever is
// shared, as a stop from anywhere else does.
import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { createActionCatalogue } from "@jskit-ai/kernel/server/actions";
import { registerVibe64ActionContext, createVibe64ActionPolicy } from "@local/vibe64-core/server/actionContext";

import { createPublishingActions } from "../../packages/vibe64-publishing/src/server/publishingActions.js";
import { registerRoutes } from "../../packages/vibe64-publishing/src/server/registerRoutes.js";
import { findRegisteredRoute, testRouteApp, withRouteProject } from "./vibe64RouteTestHelpers.js";

const owner = { username: "local", role: "owner" };

test("stopping the phone share passes the share it names to the service, and none when it names none", async () => {
  await withRouteProject(async ({ apiBase, apiRouteBase, projectContext }) => {
    const stops = [];
    const publishing = {
      async stopShare(input) {
        stops.push(input?.shareId);
        return { ok: true, share: { sharing: false } };
      }
    };
    const actions = createActionCatalogue({ policy: createVibe64ActionPolicy({ localhostCheckBypassed: false }) });
    actions.register({ contributorId: "publishing", domain: "publishing", actions: createPublishingActions({ publishing }) });
    registerVibe64ActionContext(actions, { projectContext, resolveUser: async ({ request }) => request?.vibe64User || owner,
      authorizeProject: async () => {} });
    const app = testRouteApp();
    registerRoutes(app.http, { localhostCheckBypassed: true, projectContext, publishing });
    const route = findRegisteredRoute(app, { method: "DELETE", path: `${apiRouteBase}/vibe64/publishing/share` });
    assert.ok(route, "the stop route is registered");

    const server = Fastify();
    server.decorateRequest("executeAction", function executeAction({ actionId, input }) {
      return actions.execute({ actionId, input, context: { channel: "api", surface: "app", requestMeta: { request: this } } });
    });
    server.addHook("preHandler", async (request) => { request.vibe64User = owner; });
    server.setErrorHandler((error, _request, reply) => reply.code(error.statusCode || 500).send({ code: error.code }));
    server.delete(route.path, route.handler);
    try {
      const named = await server.inject({ method: "DELETE", url: `${apiBase}/vibe64/publishing/share`, payload: { shareId: "share-1" } });
      assert.equal(named.statusCode, 200, named.body);
      const plain = await server.inject({ method: "DELETE", url: `${apiBase}/vibe64/publishing/share` });
      assert.equal(plain.statusCode, 200, plain.body);
      assert.deepEqual(stops, ["share-1", undefined]);
    } finally {
      await server.close();
    }
  });
});
