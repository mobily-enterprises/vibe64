import { createActionRouteScope } from "@jskit-ai/kernel/server/http";
import { vibe64ErrorResponse } from "@local/vibe64-core/server/serverResponses";
import { vibe64RouteHandler, vibe64RouteHttp } from "@local/vibe64-core/server/featureRoutes";
import { TRAINING_VISUAL_RESOURCE_ACTION } from "./visualResourceActions.js";

/** @typedef {import("@jskit-ai/kernel/server/types").RuntimeHttp} RuntimeHttp */

/**
 * @param {RuntimeHttp} http
 * @param {object} options
 * @param {boolean} options.localhostCheckBypassed
 */
function registerTrainingVisualResourceRoutes(http, { localhostCheckBypassed }) {
  const routes = createActionRouteScope(vibe64RouteHttp(http), {
    relativePath: "vibe64/training",
    surface: "app",
    wrapHandler: vibe64RouteHandler({ localhostCheckBypassed, projectScoped: false })
  });
  routes.serviceRoute(
    "GET",
    "/attempts/:attemptId/visuals/:visualId",
    { summary: "Read the pinned lesson diagram" },
    async (request, reply) => {
      reply.header("Cache-Control", "private, no-store");
      try {
        return await request.executeAction({
          actionId: TRAINING_VISUAL_RESOURCE_ACTION,
          input: { attemptId: request.params.attemptId, visualId: request.params.visualId }
        });
      } catch (error) {
        // A refusal keeps its own status and words. Any other failure is the server's: the route wrapper hands it to
        // the framework's 500, which never sends its message (it may name a file of the installed content).
        if (!(Number.isInteger(error?.statusCode) && error.statusCode < 500)) throw error;
        // Answered here, so the wrapper sends nothing more.
        reply.code(error.statusCode).send(vibe64ErrorResponse(error, {
          fallbackCode: "VIBE64_TRAINING_VISUAL_RESOURCE_FAILED",
          fallbackMessage: "The pinned lesson diagram could not be read."
        }));
        return undefined;
      }
    }
  );
}

export { registerTrainingVisualResourceRoutes };
