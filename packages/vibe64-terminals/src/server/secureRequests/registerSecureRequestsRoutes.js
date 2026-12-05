import { createActionRouteScope } from "@jskit-ai/kernel/server/http";
import {
  VIBE64_PROJECT_ROUTE_BASE,
  requestBody,
  requestQuery,
  vibe64RouteHandler,
  vibe64RouteHttp
} from "@local/vibe64-core/server/featureRoutes";
import {
  ACTION_ANSWER_SECURE_REQUEST,
  ACTION_LIST_SECURE_REQUESTS,
  ACTION_READ_SECURE_REQUEST,
  answerBodyValidator,
  pendingListInputValidator
} from "./secureRequestsActions.js";

// Room for a value of SECRET_QUESTION_LIMITS.valueBytes in JSON, escaped, so the service refuses a longer one itself.
const BODY_LIMIT = 128 * 1024;

/**
 * The person's routes: the request's page reads it outside any project (it learns the project from the request), and
 * answers inside its project, so the host's project gate applies to every answer.
 * @param {import("@jskit-ai/kernel/server/types").RuntimeHttp} http
 * @param {{ localhostCheckBypassed: boolean, projectContext: object }} options
 */
function registerSecureRequestsRoutes(http, { localhostCheckBypassed, projectContext }) {
  const routeHttp = vibe64RouteHttp(http, { tags: ["studio", "secure-requests"] });
  const requests = createActionRouteScope(routeHttp, {
    relativePath: "vibe64/secure-requests",
    surface: "app",
    wrapHandler: vibe64RouteHandler({
      localhostCheckBypassed,
      localRequestMessage: "Secure requests are answered only in the Vibe64 editor.",
      projectScoped: false
    })
  });
  requests.actionRoute("GET", "", {
    actionId: ACTION_LIST_SECURE_REQUESTS,
    buildInput: requestQuery,
    query: pendingListInputValidator,
    summary: "List the signed-in person's secure requests still waiting for them."
  });
  requests.actionRoute("GET", "/:requestId", {
    actionId: ACTION_READ_SECURE_REQUEST,
    buildInput: (request) => ({ requestId: request.params.requestId }),
    summary: "Read one secure request of the signed-in person's: what it asks, never a value."
  });

  const answers = createActionRouteScope(routeHttp, {
    routeBase: VIBE64_PROJECT_ROUTE_BASE,
    relativePath: "vibe64",
    surface: "app",
    wrapHandler: vibe64RouteHandler({
      localhostCheckBypassed,
      localRequestMessage: "Secure requests are answered only in the Vibe64 editor.",
      projectContext
    })
  });
  // The value travels in the body only, never in the path, so no request line or access log holds it.
  answers.actionRoute("POST", "/secure-requests/:requestId/answer", {
    actionId: ACTION_ANSWER_SECURE_REQUEST,
    body: answerBodyValidator,
    bodyLimit: BODY_LIMIT,
    buildInput: (request) => ({
      requestId: request.params.requestId,
      decision: requestBody(request)?.decision,
      ...(typeof requestBody(request)?.value === "string" ? { value: requestBody(request).value } : {})
    }),
    summary: "Answer a secure request as the signed-in person: give its secret, confirm, or decline."
  });
}

export { registerSecureRequestsRoutes };
