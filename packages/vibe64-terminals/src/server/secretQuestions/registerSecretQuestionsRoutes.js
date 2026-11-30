import { createActionRouteScope } from "@jskit-ai/kernel/server/http";
import {
  VIBE64_PROJECT_ROUTE_BASE,
  requestBody,
  vibe64RouteHandler,
  vibe64RouteHttp
} from "@local/vibe64-core/server/featureRoutes";
import {
  ACTION_DECLINE_SECRET_QUESTION,
  ACTION_GIVE_SECRET_QUESTION,
  secretValueBodyValidator
} from "./secretQuestionsActions.js";

// Room for a value of SECRET_QUESTION_LIMITS.valueBytes in JSON, escaped, so the service refuses a longer one itself.
const BODY_LIMIT = 128 * 1024;

/**
 * @param {import("@jskit-ai/kernel/server/types").RuntimeHttp} http
 * @param {{ localhostCheckBypassed: boolean, projectContext: object }} options
 */
function registerSecretQuestionsRoutes(http, { localhostCheckBypassed, projectContext }) {
  const routes = createActionRouteScope(vibe64RouteHttp(http, { tags: ["studio", "vibe64-sessions", "secret-questions"] }), {
    routeBase: VIBE64_PROJECT_ROUTE_BASE,
    relativePath: "vibe64",
    surface: "app",
    wrapHandler: vibe64RouteHandler({
      localhostCheckBypassed,
      localRequestMessage: "Vibe64 session routes only accept loopback Studio requests.",
      projectContext
    })
  });
  // The value travels in the body only, never in the path, so no request line or access log holds it.
  routes.actionRoute("POST", "/sessions/:sessionId/secrets/:name", {
    actionId: ACTION_GIVE_SECRET_QUESTION,
    body: secretValueBodyValidator,
    bodyLimit: BODY_LIMIT,
    buildInput: (request) => ({ value: requestBody(request)?.value, sessionId: request.params.sessionId, name: request.params.name }),
    summary: "Give a private value this session asked for; its AI is told the file that holds it."
  });
  routes.actionRoute("POST", "/sessions/:sessionId/secrets/:name/decline", {
    actionId: ACTION_DECLINE_SECRET_QUESTION,
    buildInput: (request) => ({ sessionId: request.params.sessionId, name: request.params.name }),
    summary: "Decline a private value this session asked for; its AI is told."
  });
}

export { registerSecretQuestionsRoutes };
